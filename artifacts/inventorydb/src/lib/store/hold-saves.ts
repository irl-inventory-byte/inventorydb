import type { PoolClient } from "pg";

/**
 * Holding saves for a rebuild piece (event totals recounts, receipts, field usage): a transaction that locks
 * events and items SHARE. All three use this one helper, so none of them queues saves behind a slow save.
 *
 * Requesting that lock waits for the saves already writing, and every save that starts meanwhile queues behind
 * the request. With saves always in flight (5 lakh events a day) one slow save (a note edit of a big past
 * handover takes 5–15 s at 15M events) made every other save wait for it plus the piece: at 15M events saves
 * waited ~10 s (median) while the receipts and field usage rebuilds ran together. So before each try, the
 * saves writing at that moment are waited for without requesting the lock (new saves go ahead meanwhile), and the try itself only waits a bounded time; on timeout the request is
 * withdrawn and the queued saves go ahead. Only the last try waits as long as it takes, and then only for saves
 * that started after the previous wait. Everything runs on `client` (the rebuild's own connection), so no
 * other pool connection is used.
 */
const LOCK_WAITS: readonly number[] = [25, 50, 100, 200];
/** Before each try, how long at most to wait (without queueing saves) for the saves already writing to finish. */
const IN_FLIGHT_WAIT_MS = 30_000;
/** Lock modes a save (or another writer) holds on events / items that conflict with SHARE. */
const WRITE_MODES = ["RowExclusiveLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `fn` in a transaction on `client` that holds saves (see above); rolled back if it throws. */
export async function holdingSaves<T>(client: PoolClient, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = LOCK_WAITS[attempt];
    await savesInFlightDone(client);
    try {
      await client.query("begin");
      if (wait !== undefined) await client.query("select set_config('lock_timeout', $1, true)", [`${wait}ms`]);
      await client.query("lock table events, items in share mode");
      // Only the wait for saves is bounded; `fn` runs with the server's default.
      if (wait !== undefined) await client.query("select set_config('lock_timeout', '0', true)");
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      if (wait === undefined || (err as { code?: string } | null)?.code !== "55P03") throw err;
    }
  }
}

/**
 * Wait (at most IN_FLIGHT_WAIT_MS) until the transactions writing to events or items right now have ended,
 * polling pg_locks instead of requesting a lock. Later transactions of the same connections don't count
 * (matched by virtual transaction id).
 */
async function savesInFlightDone(client: PoolClient): Promise<void> {
  const sql = `select pid, virtualtransaction as vx from pg_locks
               where locktype = 'relation' and granted and pid <> pg_backend_pid()
                 and database = (select oid from pg_database where datname = current_database())
                 and relation in ('events'::regclass, 'items'::regclass) and mode = any($1)`;
  const inFlight = async () => {
    const res = await client.query<{ pid: number; vx: string }>(sql, [WRITE_MODES]);
    return new Set(res.rows.map((r) => `${r.pid}/${r.vx}`));
  };
  let waiting = await inFlight();
  const until = Date.now() + IN_FLIGHT_WAIT_MS;
  while (waiting.size && Date.now() < until) {
    await sleep(15);
    const now = await inFlight();
    waiting = new Set([...waiting].filter((k) => now.has(k)));
  }
}
