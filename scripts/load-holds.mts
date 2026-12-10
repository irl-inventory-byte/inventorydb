// Load test (not part of `npm test`): do the jobs that hold saves still get their turn when saves never pause?
//
// Jobs that hold saves (rebuild pieces, copy fills, repairs, the zero-row prune) wait only 25/50/100/200 ms per try
// for the saves already writing, then back off and try again; the last try waits without limit. This runs each job
// twice, once with no saves ("quiet") and once while saver loops write handovers back to back ("saving"), and
// prints how long each took, how many lock-wait retries and unbounded waits it needed, and how long saves took.
//
//   DATABASE_URL=… npx tsx scripts/load-holds.mts
//   SAVERS=4        concurrent saver loops (another server process: their own pool of connections)
//   SAVE_GAP_MS=0   pause between one loop's saves (0: back to back, ~80 lakh events/day here; 2000 ≈ 5 lakh/day)
//   HOLD_WAITS=none every hold waits without limit from the first try (as before bounded waits), to compare
//
// It force-rebuilds the movement totals and deliberately corrupts some, so it only runs against a scratch database
// (name starting with lt, e.g. the 15M-event copy of LOAD-TEST.md, or a plain copy of the dev database). Test rows
// use ids starting with LH- and are removed at the end.
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { TOTAL_TABLES } from "../src/lib/store/event-totals";
import { HoldStats, LOCK_WAITS as HOLD_LOCK_WAITS, holdTotals, withHoldStats } from "../src/lib/store/hold-saves";
import type { Row } from "../src/lib/schema";
import { readEnvNumber } from "../src/lib/env-number";

const url = process.env.DATABASE_URL ?? "";
if (!/\/lt[^/]*$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt<name> tsx scripts/load-holds.mts (a scratch database, never the real one)");
  process.exit(1);
}
let SAVERS: number;
let SAVE_GAP_MS: number;
try {
  SAVERS = readEnvNumber("SAVERS", process.env.SAVERS, 4, { min: 1, max: 32, whole: true, what: "number of saver loops" });
  SAVE_GAP_MS = readEnvNumber("SAVE_GAP_MS", process.env.SAVE_GAP_MS, 0, { what: "pause in ms" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const ITEMS = 200;
// HOLD_WAITS=none: every hold waits without limit from the first try (the behaviour before bounded waits), to compare.
if (process.env.HOLD_WAITS === "none") HOLD_LOCK_WAITS.length = 0;

const pool = createPool(url);
const savePool = createPool(url);
const app = new PostgresBackend(pool); // runs the jobs
const saver = new PostgresBackend(savePool); // another server process saving handovers

const IST = 5.5 * 3600_000;
/** A time within the last 30 hours (IST), so saves land in the hours and days the regular checks look at. */
const recentTime = () => new Date(Date.now() + IST - Math.random() * 30 * 3600_000).toISOString().slice(0, 19) + "+05:30";
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)];
const HUBS = ["LH-HUB1", "LH-HUB2", "LH-HUB3"];
const PEOPLE = ["LH-P1", "LH-P2", "LH-P3", "LH-P4"];
const ev = (id: string, item: string): Row => {
  const t = recentTime();
  return {
    event_id: id, batch_id: `LH-B-${id}`, item_id: item, action: pick(["check_out", "check_in", "transfer"]),
    from_person: "Hub", to_person: "Load", hub: pick(HUBS), status_after: pick(["with_fo", "in_stock"]), occurred_at: t,
    recorded_at: t, recorded_by: "lh@example.com", note: "", from_id: "", to_id: pick(PEOPLE), from_hub: pick(HUBS),
  };
};

async function cleanup() {
  const items = await pool.query<{ item_id: string }>("select item_id from items where item_id like 'LH-%'");
  for (const r of items.rows) await app.deleteItemAndHistory(r.item_id);
  const evs = await pool.query<{ event_id: string }>("select event_id from events where event_id like 'LH-%'");
  for (const r of evs.rows) await app.deleteRow("events", r.event_id);
}

/** Saver loops: handovers of 1–5 events, every third save an edit of an earlier event (leaves zero rows behind). */
let runs = 0;
function startSaving() {
  const run = runs++;
  let stop = false;
  const ms: number[] = [];
  let events = 0;
  let failed = 0;
  let lastError = "";
  const loop = async (w: number) => {
    const mine: Row[] = [];
    for (let k = 0; !stop; k++) {
      const t = performance.now();
      try {
        if (mine.length && k % 3 === 0) {
          const old = pick(mine);
          await saver.upsert("events", [{ ...ev(old.event_id, old.item_id), batch_id: old.batch_id }]);
          events++;
        } else {
          const batch = Array.from({ length: 1 + Math.floor(Math.random() * 5) }, (_, i) =>
            ev(`LH-${run}-${w}-${k}-${i}`, `LH-I${Math.floor(Math.random() * ITEMS)}`),
          );
          await saver.append("events", batch);
          mine.push(...batch);
          events += batch.length;
        }
        ms.push(performance.now() - t);
      } catch (err) {
        failed++;
        lastError = err instanceof Error ? err.message : String(err);
        await new Promise((r) => setTimeout(r, 100));
      }
      if (SAVE_GAP_MS) await new Promise((r) => setTimeout(r, SAVE_GAP_MS));
    }
  };
  const started = performance.now();
  const loops = Array.from({ length: SAVERS }, (_, w) => loop(w));
  return {
    async stop() {
      stop = true;
      await Promise.all(loops);
      const secs = (performance.now() - started) / 1000;
      ms.sort((a, b) => a - b);
      const q = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] ?? 0);
      return `${ms.length} saves (${events} events, ${Math.round(events / secs)}/s ≈ ${Math.round((events / secs) * 86_400 / 100_000)} lakh/day), ` +
        `${failed} failed${lastError ? ` (${lastError})` : ""}; save ms p50 ${q(0.5)}, p99 ${q(0.99)}, max ${q(1)}`;
    },
  };
}

/** Make an hourly row of yesterday wrong (checkRecent recounts the hour). */
async function corruptHour() {
  const recent = new Date(Date.now() + IST - 86_400_000).toISOString().slice(0, 10);
  const { table } = TOTAL_TABLES[1];
  const hour = await pool.query(
    `update ${table} set n = n + 1 where ctid = (select ctid from ${table} where hour >= $1 and hour like '____-__-__T__' limit 1) returning hour`,
    [recent],
  );
  if (!hour.rowCount) throw new Error("no hourly row in the last two days to corrupt");
}

/**
 * Make 3,000 rows of an all-time copy wrong (checkCopies mends them in two held chunks). Holding saves, as the app
 * does: saves update the same rows, so the update would otherwise deadlock with them.
 */
async function corruptCopy() {
  const { all } = TOTAL_TABLES[1];
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("lock table events, items in share mode");
    await client.query(`update ${all} set n = n + 1 where ctid in (select ctid from ${all} limit 3000)`);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

type Result = { job: string; mode: string; secs: number; stats: HoldStats; note: string };
const results: Result[] = [];

async function timed(job: string, mode: string, fn: () => Promise<string>) {
  const stats = new HoldStats();
  const t = performance.now();
  const note = await withHoldStats(stats, fn);
  const secs = (performance.now() - t) / 1000;
  results.push({ job, mode, secs, stats, note });
  console.log(`---- ${mode} ${job}: ${secs.toFixed(1)} s, ${stats}${note ? `, ${note}` : ""}`);
}

async function round(mode: "quiet" | "saving") {
  const saving = mode === "saving" ? startSaving() : null;
  let stopped = false;
  try {
    if (saving) await new Promise((r) => setTimeout(r, 2000)); // saves in full flow first
    await timed("full rebuild", mode, async () => {
      await app.totals.rebuild({ force: true });
      return "";
    });
    await corruptHour();
    await timed("hour repair (checkRecent)", mode, async () => `recounted ${(await app.totals.checkRecent()).join(", ") || "nothing"}`);
    await corruptCopy();
    await timed("copy repair (checkCopies)", mode, async () => `mended ${(await app.totals.checkCopies()).join(", ") || "nothing"}`);
    await timed("zero-row prune", mode, async () => `removed ${await app.totals.pruneZeroRows()} rows`);
    if (saving) console.log(`---- ${mode} saves: ${await saving.stop()}`);
    stopped = true;
  } finally {
    if (saving && !stopped) await saving.stop();
  }
}

try {
  await cleanup();
  // The items the saves move (events are saved for them, as for a handover of existing items).
  await saver.append(
    "items",
    Array.from({ length: ITEMS }, (_, i) => ({ item_id: `LH-I${i}`, item_type: pick(["rig", "mobile", "power_bank"]), status: "in_stock", current_hub: "LH-HUB1" })),
  );
  // Some saves before the quiet round too, so recent hours have rows to corrupt and edits left zero rows.
  const warmup = startSaving();
  await new Promise((r) => setTimeout(r, 3000));
  console.log(`warm-up: ${await warmup.stop()}`);
  const count = await pool.query<{ n: number }>("select count(*)::int as n from events");
  console.log(`events: ${count.rows[0].n}; saver loops: ${SAVERS}, gap ${SAVE_GAP_MS} ms; hold waits ${HOLD_LOCK_WAITS.join('/') || 'unbounded'}`);
  await round("quiet");
  await round("saving");
  console.log("\njob | quiet s | saving s | holds | retries | unbounded | wait in all (ms) | writes | write retries");
  for (const job of [...new Set(results.map((r) => r.job))]) {
    const q = results.find((r) => r.job === job && r.mode === "quiet")!;
    const s = results.find((r) => r.job === job && r.mode === "saving")!;
    console.log(
      `${job} | ${q.secs.toFixed(1)} | ${s.secs.toFixed(1)} | ${q.stats.holds}/${s.stats.holds} | ${q.stats.retries}/${s.stats.retries} | ` +
        `${q.stats.unbounded}/${s.stats.unbounded} | ${Math.round(q.stats.totalWaitMs)}/${Math.round(s.stats.totalWaitMs)} | ` +
        `${q.stats.writes}/${s.stats.writes} | ${q.stats.writeRetries}/${s.stats.writeRetries}`,
    );
  }
  console.log(`whole run: ${holdTotals}`);
} finally {
  await cleanup();
  await app.totals.rebuild({ force: true }); // leave the totals exact after the deliberate corruption
  await pool.end();
  await savePool.end();
}
