// Load-test helper (see scripts/LOAD-TEST.md, step 7): runs the daily check of the field usage spans
// (FoCheckouts.checkSpans) once against DATABASE_URL (a scratch database, never the real one) and logs each piece,
// one JSON line per piece to the file given as the first argument: {t, items, ms, next, diff, read} with `ms` the
// piece's measured time (what the check sizes pieces by: next item ids + state + comparison), `next` / `diff` the
// item-id lookup and the comparison statement alone, and `read` the database's blocks read from disk (not shared
// buffers) during the piece, which counts other sessions' reads too. A last line has the whole check's result.
// COLD=1 first pushes the field usage tables out of shared buffers (a forced index scan over a slice of the events,
// as a busy server would) so the first pieces read from disk. Run the save and dashboard loops alongside to see
// what the check costs them; the check itself pauses as long as each piece took before the next one.
import { appendFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { createPool } from "../src/lib/store/postgres";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";

const [out] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!out || !/\/lt[^/]*$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m [COLD=1] tsx scripts/load-test-spans-check.mts <out.jsonl>");
  process.exit(1);
}
const log = (r: Record<string, unknown>) => appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), ...r })}\n`);
const pool = createPool(url);

const blocksRead = async () =>
  Number((await pool.query<{ n: string }>("select blks_read as n from pg_stat_database where datname = current_database()")).rows[0].n);

if (process.env.COLD === "1") {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local enable_seqscan = off");
    await c.query("set local enable_bitmapscan = off");
    await c.query("select count(note) from events where occurred_at > '2000'");
    await c.query("commit");
  } finally {
    c.release();
  }
}

// Time the check's statements on the connection it holds (the one it takes from the pool for its lock).
let piece: { items: number; next: number; diff: number; read: number; at: number } | null = null;
const connect = pool.connect.bind(pool) as (...a: unknown[]) => Promise<PoolClient> | undefined;
(pool as unknown as { connect: (...a: unknown[]) => unknown }).connect = (...a: unknown[]) =>
  // pool.query checks out with a callback: pass those straight through (only the check's own client is timed).
  a.length ? connect(...a) : timed();
const timed = async () => {
  const c = (await connect()) as PoolClient;
  const query = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
  c.query = (async (...a: unknown[]) => {
    const sql = typeof a[0] === "string" ? a[0] : "";
    const isNext = sql.includes("d(id, k) as (");
    const isDiff = sql.includes("with r as materialized");
    if (isNext) piece = { items: 0, next: 0, diff: 0, read: await blocksRead(), at: performance.now() };
    const at = performance.now();
    const res = await query(...a);
    if (piece && isNext) piece.next = Math.round(performance.now() - at);
    if (piece && isDiff) {
      // The first comparison after the ids is the piece's (later ones are under the item locks, before a fix).
      const p = piece;
      piece = null;
      p.diff = Math.round(performance.now() - at);
      p.items = ((a[1] as unknown[][])[0] ?? []).length;
      log({ items: p.items, ms: Math.round(performance.now() - p.at), next: p.next, diff: p.diff, read: (await blocksRead()) - p.read });
    }
    return res;
  }) as typeof c.query;
  return c;
};

const fo = new FoCheckouts(pool);
const started = performance.now();
const res = await fo.checkSpans();
log({ done: true, ms: Math.round(performance.now() - started), checked: res?.checked ?? null, fixed: res?.fixed.length ?? null });
await pool.end();
