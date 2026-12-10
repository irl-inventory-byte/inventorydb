import { AsyncLocalStorage } from "node:async_hooks";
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
/** Mutable only so the load test (scripts/load-holds.mts) can compare with one unbounded wait from the first try. */
export const LOCK_WAITS: number[] = [25, 50, 100, 200];
/** Before each try, how long at most to wait (without queueing saves) for the saves already writing to finish. */
const IN_FLIGHT_WAIT_MS = 30_000;
/** Lock modes a save (or another writer) holds on events / items that conflict with SHARE. */
const WRITE_MODES = ["RowExclusiveLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * What holding saves cost one job (a rebuild, fill, repair or prune; see withHoldStats), logged when it ends: how
 * often it held saves and for how long, how long it waited for its turn, and how many bounded tries ran out. Retries
 * are normal under steady saves; a hold that needed the unbounded last try means saves hardly ever paused for the
 * job (the sign of a job starved by saves). `writes`/`writeRetries`: differences written without holding saves
 * (event totals' applyingDifferences) and their tries that timed out on a row a save was writing.
 */
export class HoldStats {
  holds = 0;
  /** Bounded tries that timed out waiting for the saves in flight. */
  retries = 0;
  /** Holds that got the lock only on the last, unbounded try. */
  unbounded = 0;
  /** Longest / total time a hold waited before it held saves, including saves-in-flight waits and retries (ms). */
  longestWaitMs = 0;
  totalWaitMs = 0;
  /** Longest time saves were held (lock granted until commit, ms). */
  longestHoldMs = 0;
  writes = 0;
  writeRetries = 0;

  add(o: HoldStats): void {
    this.holds += o.holds;
    this.retries += o.retries;
    this.unbounded += o.unbounded;
    this.totalWaitMs += o.totalWaitMs;
    this.longestWaitMs = Math.max(this.longestWaitMs, o.longestWaitMs);
    this.longestHoldMs = Math.max(this.longestHoldMs, o.longestHoldMs);
    this.writes += o.writes;
    this.writeRetries += o.writeRetries;
  }

  toString(): string {
    if (!this.holds && !this.writes) return "saves not held, nothing written";
    const parts: string[] = [];
    if (this.holds) {
      parts.push(
        `held saves ${this.holds} times, at most ${Math.round(this.longestHoldMs)} ms; waited for its turn at most ` +
          `${Math.round(this.longestWaitMs)} ms (${Math.round(this.totalWaitMs)} ms in all), ${this.retries} lock-wait retries, ` +
          `${this.unbounded} unbounded waits`,
      );
    }
    if (this.writes) parts.push(`${this.writes} writes without holding saves, ${this.writeRetries} retried`);
    return parts.join("; ");
  }
}

/**
 * Every hold of saves (and difference write) in this process since it started, and the current job's stats. Kept on
 * globalThis so a second copy of this module (tsx scripts can load it both as ESM and CommonJS) shares them.
 */
const shared = ((globalThis as { [k: symbol]: unknown })[Symbol.for("inventorydb.holdStats")] ??= {
  totals: new HoldStats(),
  current: new AsyncLocalStorage<HoldStats[]>(),
}) as { totals: HoldStats; current: AsyncLocalStorage<HoldStats[]> };
export const holdTotals = shared.totals;
const current = shared.current;

/**
 * Run `fn` collecting the cost of every hold of saves it makes (also those made by what it calls) into `stats`. Nests:
 * a job inside another (a prune at the end of a rebuild) adds to both.
 */
export function withHoldStats<T>(stats: HoldStats, fn: () => Promise<T>): Promise<T> {
  return current.run([...(current.getStore() ?? []), stats], fn);
}

/** Add to the current jobs' stats (withHoldStats) and to holdTotals. */
export function noteHold(o: HoldStats): void {
  for (const stats of current.getStore() ?? []) stats.add(o);
  holdTotals.add(o);
}

/**
 * Log what a job's holds of saves cost; warn when a hold needed the unbounded last try (saves were writing every time
 * the job tried to take its turn, so it waited as long as they kept coming).
 */
export function logHolds(tag: string, what: string, stats: HoldStats): void {
  console.log(`${tag} ${what}: ${stats}`);
  if (stats.unbounded) {
    console.warn(`${tag} ${stats.unbounded} of ${stats.holds} holds of saves needed the unbounded wait (${what}): saves hardly paused`);
  }
}

/** Run `fn` in a transaction on `client` that holds saves (see above); rolled back if it throws. */
export async function holdingSaves<T>(client: PoolClient, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const one = new HoldStats();
  one.holds = 1;
  const started = performance.now();
  let heldAt = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      const wait = LOCK_WAITS[attempt];
      // With no bounded tries configured (load-test comparison), every wait is unbounded by design: not counted.
      one.unbounded = wait === undefined && LOCK_WAITS.length ? 1 : 0;
      await savesInFlightDone(client);
      try {
        await client.query("begin");
        if (wait !== undefined) await client.query("select set_config('lock_timeout', $1, true)", [`${wait}ms`]);
        await client.query("lock table events, items in share mode");
        heldAt = performance.now();
        // Only the wait for saves is bounded; `fn` runs with the server's default.
        if (wait !== undefined) await client.query("select set_config('lock_timeout', '0', true)");
        const out = await fn(client);
        await client.query("commit");
        return out;
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        if (wait === undefined || (err as { code?: string } | null)?.code !== "55P03") throw err;
        one.retries++;
      }
    }
  } finally {
    if (heldAt) {
      one.totalWaitMs = one.longestWaitMs = heldAt - started;
      one.longestHoldMs = performance.now() - heldAt;
      noteHold(one);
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
