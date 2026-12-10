// Load-test helper (see scripts/LOAD-TEST.md, step 9): does a small check-out of an item still finish in under
// a second while a big handover of that same item is being saved? Run against DATABASE_URL (a scratch database at
// ~15M events, never the real one).
//
// Each round saves one big new check-out (BIG distinct items, default 300: the events appended, then the items
// written, the same two transactions as a handover) and, while it runs, SMALL_LOOPS loops (default 2) of small
// check-outs of 1–3 items picked from the big handover's own items, one after another (100 ms apart). Every
// statement of the big save is timed, so each small save is put in the phase the big save was in when the small
// one started:
//  - "insert": the big save's events insert (no item locks yet; small saves should not wait for it);
//  - "held":   from the big save's per-item locks to its commit (field usage, item summaries, receipts and the
//              totals of its items; small saves of the same items wait for this part);
//  - "items":  the big save's second transaction (items written, under the same per-item locks).
// Before the rounds, QUIET small check-outs (default 20) run with nothing else saving, as the baseline.
//
// Prints a table per phase (count, median, p90, max) plus the big save's own phases, writes one JSON line per save
// to the file given as the first argument, and exits 1 (REGRESSION) when, for any phase, the median small check-out
// started in it takes longer than LIMIT_MS (default 1000). Small saves over LIMIT_MS are listed with the phase and
// the big save's slowest statements of that round. Results and the current state: scripts/LOAD-TEST.md.
// Options (environment): ROUNDS (default 8), BIG, SMALL_LOOPS, QUIET, LIMIT_MS. New rows use ids starting LTB-.
import { appendFileSync, writeFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import type { Row } from "../src/lib/schema";
import { readEnvNumber } from "../src/lib/env-number";

const [out] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!out || !/\/lt[^/?]*(\?|$)/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m tsx scripts/load-test-big-handover.mts <out.jsonl>");
  process.exit(1);
}
let rounds: number, bigSize: number, smallLoops: number, quiet: number, limitMs: number;
try {
  const whole = { min: 1, whole: true };
  rounds = readEnvNumber("ROUNDS", process.env.ROUNDS, 8, { ...whole, what: "number of rounds" });
  bigSize = readEnvNumber("BIG", process.env.BIG, 300, { ...whole, what: "number of items" });
  smallLoops = readEnvNumber("SMALL_LOOPS", process.env.SMALL_LOOPS, 2, { ...whole, what: "number of loops" });
  quiet = readEnvNumber("QUIET", process.env.QUIET, 20, { ...whole, what: "number of saves" });
  limitMs = readEnvNumber("LIMIT_MS", process.env.LIMIT_MS, 1000, { min: 1, what: "milliseconds" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
writeFileSync(out, "");
const log = (r: Record<string, unknown>) => appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), ...r })}\n`);

// The big save gets a pool of its own, with every statement timed (the small saves' pool queues nothing behind it).
interface Stmt { sql: string; from: number; ms: number }
let stmts: Stmt[] = [];
const bigPool = createPool(url);
bigPool.on("connect", (client: PoolClient) => {
  const orig = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as unknown as { query: (...a: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const res = orig(...args);
    // Promise-style calls only (the store's); callback-style ones go straight through.
    if (!(res instanceof Promise) || typeof args[0] !== "string") return res;
    const from = performance.now();
    const sql = args[0].replace(/\s+/g, " ").trim();
    return res.then((r) => (stmts.push({ sql, from, ms: performance.now() - from }), r));
  };
});
const big = new PostgresBackend(bigPool);
const smallPool = createPool(url);
const small = new PostgresBackend(smallPool);

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (r: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fos = (await smallPool.query("select name as to_person, person_id as to_id from people where role = 'fo' and active = 'true'"))
  .rows as { to_person: string; to_id: string }[];
if (fos.length < 2) throw new Error("need at least two active FOs in the scratch database");

/** A new check-out of `chosen` (events appended, then the items written), timed from the first write. */
async function checkOut(db: PostgresBackend, chosen: Row[], tag: string): Promise<number> {
  const batch = `LTB-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const fo = pick(fos);
  const at = nowIst();
  const events: Row[] = chosen.map((it, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: it.item_id, action: "check_out", from_person: "Hub",
    to_person: fo.to_person, hub: it.current_hub, status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "loadtest@example.com", note: "", from_id: "", to_id: fo.to_id, from_hub: it.current_hub,
  }));
  const started = performance.now();
  await db.append("events", events);
  await db.upsert("items", chosen.map((it, i) => ({ ...it, status: "with_fo", current_holder: fo.to_id, last_event_id: events[i].event_id, updated_at: at })));
  return performance.now() - started;
}
const smallPick = (pool: Row[]) => [...new Set(Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => pick(pool)))];

interface Small { phase: string; ms: number; round: number }
const smalls: Small[] = [];
const bigs: { insert: number; held: number; items: number; total: number }[] = [];
const slowest: string[] = [];

// Baseline: small check-outs with nothing else saving.
const quietItems = (await smallPool.query("select * from items order by random() limit 200")).rows.map(text);
for (let i = 0; i < quiet; i++) {
  const ms = await checkOut(small, smallPick(quietItems), "Q");
  smalls.push({ phase: "quiet", ms, round: 0 });
  log({ kind: "small", phase: "quiet", ms: Math.round(ms) });
  await sleep(100);
}

for (let round = 1; round <= rounds; round++) {
  const items = (await smallPool.query("select * from items order by random() limit $1", [bigSize])).rows.map(text);
  stmts = [];
  let done = false;
  const bigStart = performance.now();
  const bigSave = checkOut(big, items, "BIG").finally(() => (done = true));
  const started: { from: number; ms: number }[] = [];
  const loops = Array.from({ length: smallLoops }, async () => {
    while (!done) {
      const from = performance.now();
      try {
        started.push({ from, ms: await checkOut(small, smallPick(items), "S") });
      } catch (err) {
        log({ kind: "small", round, error: String((err as Error).message) });
        throw err;
      }
      await sleep(100);
    }
  });
  const bigMs = await bigSave;
  await Promise.all(loops);
  // The big save's phases from its statements: the first per-item lock (the events transaction's lockItems), that
  // transaction's commit, then the items transaction.
  const isLock = (s: Stmt) => s.sql.includes("pg_advisory_xact_lock(81520");
  const lock1 = stmts.find(isLock);
  const commit1 = stmts.find((s) => s.sql === "commit");
  if (!lock1 || !commit1) throw new Error("could not find the big save's per-item lock and commit in its statements");
  const phaseAt = (t: number) => (t < lock1.from ? "insert" : t < commit1.from + commit1.ms ? "held" : "items");
  const b = {
    insert: lock1.from - bigStart,
    held: commit1.from + commit1.ms - lock1.from,
    items: bigStart + bigMs - (commit1.from + commit1.ms),
    total: bigMs,
  };
  bigs.push(b);
  const top = [...stmts].sort((x, y) => y.ms - x.ms).slice(0, 4).map((s) => `${Math.round(s.ms)} ms ${s.sql.slice(0, 70)}`);
  log({ kind: "big", round, items: items.length, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Math.round(v)])), top });
  for (const s of started) {
    const phase = phaseAt(s.from);
    smalls.push({ phase, ms: s.ms, round });
    log({ kind: "small", round, phase, ms: Math.round(s.ms) });
    if (s.ms > limitMs) slowest.push(`round ${round}: ${Math.round(s.ms)} ms (started in "${phase}"); big save's slowest: ${top.slice(0, 2).join(" | ")}`);
  }
  console.log(
    `round ${round}: big ${items.length} items ${(bigMs / 1000).toFixed(1)} s (insert ${(b.insert / 1000).toFixed(1)} s, held ${(b.held / 1000).toFixed(1)} s, items ${(b.items / 1000).toFixed(1)} s); ${started.length} small saves`,
  );
  await sleep(2000);
}
await Promise.all([bigPool.end(), smallPool.end()]);

const q = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : NaN;
};
const row = (name: string, a: number[]) =>
  console.log(`${name.padEnd(28)} ${String(a.length).padStart(5)} ${String(q(a, 0.5)).padStart(8)} ${String(q(a, 0.9)).padStart(8)} ${String(a.length ? Math.round(Math.max(...a)) : NaN).padStart(8)}`);
console.log(`\nsmall check-outs (ms)        count   median      p90      max`);
row("quiet (nothing else saving)", smalls.filter((s) => s.phase === "quiet").map((s) => s.ms));
const during = smalls.filter((s) => s.phase !== "quiet");
for (const p of ["insert", "held", "items"]) row(`  started in big "${p}"`, during.filter((s) => s.phase === p).map((s) => s.ms));
row("during big saves (all)", during.map((s) => s.ms));
console.log(`\nbig check-outs (ms)          count   median      p90      max`);
for (const k of ["insert", "held", "items", "total"] as const) row(`  ${k}`, bigs.map((b) => b[k]));
for (const s of slowest) console.log(`over ${limitMs} ms: ${s}`);
// Judged per phase: small saves started during the insert loop many times each (they don't wait), so a median over
// all of them hides the one or two per round that wait for the big save's held part.
const bad: string[] = [];
for (const p of ["insert", "held", "items"]) {
  const a = during.filter((s) => s.phase === p).map((s) => s.ms);
  if (a.length && q(a, 0.5) > limitMs) bad.push(`started in big "${p}": median ${q(a, 0.5)} ms`);
}
if (!during.length) bad.push("no small save ran during a big save");
if (bad.length) {
  console.log(`\nREGRESSION (limit ${limitMs} ms): ${bad.join("; ")}`);
  process.exit(1);
}
console.log(`\nOK: median small check-out in every phase of the big saves <= ${limitMs} ms`);
