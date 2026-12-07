// One kept-table rebuild cut short while the other three run, against a real Postgres (DATABASE_URL); skipped
// without one. After a fresh database or a layout change the four full rebuilds (event totals, item summaries,
// receipts, field usage) run side by side, each with its own lock key (rebuild-locks.ts). If one of them fails
// part way (an error, or the server restarting), the others carry on and the next start runs the unfinished one
// again. For each of the four in turn, with saves flowing throughout (new handovers and note edits of old ones,
// as in test-rebuild-saves.mts), this checks:
//  1. the rebuild fails part way (thrown from its tests-only afterPiece hook, once the others have got as far);
//     its table stays not ready, with the error reported in its status, and the other three carry on;
//  2. a second start of it (from the other "server process", as after a restart, while the others still run)
//     gets its lock and runs; when the other three have finished they are all ready, and the failed table is
//     still not ready (the second start is part way through);
//  3. the second start completes and the table is ready; no save failed; the cut-short run let go of everything
//     (its lock key and any hold of saves) before the second start; no save waited longer than SAVE_LIMIT_MS
//     (default 5000 ms, env TEST_SAVE_LIMIT_MS) at any point, and saves over SAVE_BOUND_MS (default 2000 ms, env
//     TEST_SAVE_BOUND_MS) came in at most SLOW_MOMENTS_ALLOWED separate moments (default 1, env
//     TEST_SLOW_MOMENTS), each printed with the rebuild holds behind it (save-waits.ts explains why: the shared
//     test disk now and then stalls a rebuild piece that holds saves, pushing one save past 2 s);
//  4. every page read (dashboard counts, receipts, field usage, newest event per item) shows the same numbers
//     from the rebuilt tables as straight from the events: nothing wrong was left marked ready.
//
// Seeds ~40,000 events in 20,000 batches over 45 days, written straight to the tables (every kept table is
// marked stale). Test rows use ids starting with TF- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import { summaryFor } from "../src/lib/store/item-summaries";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import { HoldWatcher, describeHold, longestHold, slowMoments, type TimedSave } from "./save-waits";
import type { EventFilter, LatestOptions } from "../src/lib/store/backend";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuild-fail: skipped (no DATABASE_URL)");
  process.exit(0);
}
const SAVE_BOUND_MS = Number(process.env.TEST_SAVE_BOUND_MS || 2000);
const SAVE_LIMIT_MS = Number(process.env.TEST_SAVE_LIMIT_MS || 5000);
const SLOW_MOMENTS_ALLOWED = Number(process.env.TEST_SLOW_MOMENTS || 1);
const ITEMS = 4000;
const BATCHES = 20_000;
const SAVERS = 3;
/** The failing rebuild throws after this many pieces; its second start pauses there until the others are done. */
const FAIL_AT = 2;
const WAIT_MS = 120_000;

const pool = createPool(process.env.DATABASE_URL);
// Two "server processes": the first runs of the rebuilds and half the saves on one, the second start of the
// failed rebuild and the other saves on the other.
const a = new PostgresBackend(pool);
const b = new PostgresBackend(pool);
// Pages are read through a third that never starts a rebuild of its own (a stale read normally starts one).
const r = new PostgresBackend(pool);
/** Which rebuilds hold saves, and for how long (its own connection, outside the pool). */
const watcher = new HoldWatcher(process.env.DATABASE_URL);
for (const kept of [r.totals, r.summaries, r.receiptHeads, r.fo]) {
  (kept as unknown as { rebuild: () => Promise<void> }).rebuild = () => Promise.resolve();
}

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (row: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The seeded rigs (item_type rig: k % 4 = 1). */
const RIGS = Array.from({ length: ITEMS / 4 }, (_, i) => `TF-I${i * 4 + 1}`);

async function cleanup() {
  await pool.query("delete from events where event_id like 'TF-%'");
  await pool.query("delete from items where item_id like 'TF-%'");
}

async function markAllStale() {
  await EventTotals.markStale(pool);
  await ItemSummaries.markStale(pool);
  await ReceiptHeads.markStale(pool);
  await FoCheckouts.markStale(pool);
}

async function seed() {
  await pool.query(
    `insert into items (item_id, item_type, status, current_hub)
     select 'TF-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k % 4 + 1], 'in_stock', 'TF-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TF-E' || bt || '-' || j, 'TF-B' || lpad(bt::text, 6, '0'), 'TF-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TF', 'TF-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tf@example.com', '', '', 'TF-P' || bt % 7, 'TF-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-10-20T00:00:00+05:30' + bt * interval '194 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await markAllStale();
  await pool.query("analyze events, items");
}

/** A new check-out of 1–3 test items (events, then the items: the same two transactions as a handover). */
async function newHandover(db: PostgresBackend, k: number) {
  const batch = `TF-N${k}-${Date.now()}`;
  const ids = [...new Set(Array.from({ length: 1 + (k % 3) }, (_, i) => `TF-I${((k * 7 + i * 13) % ITEMS) + 1}`))];
  const at = nowIst();
  const events: Row[] = ids.map((id, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: id, action: "check_out", from_person: "Hub",
    to_person: "Asha TF", hub: "TF-HUB", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "tf@example.com", note: "", from_id: "", to_id: "TF-P1", from_hub: "TF-HUB0",
  }));
  await db.append("events", events);
  // Whole rows, as the app writes them (an upsert replaces the row: a missing item_type would stop a rig being one).
  const items = (await pool.query("select * from items where item_id = any($1)", [ids])).rows.map(text);
  const byId = new Map(items.map((row) => [row.item_id, row]));
  await db.upsert("items", ids.map((id, i) => ({ ...byId.get(id)!, status: "with_fo", current_holder: "TF-P1", last_event_id: events[i].event_id, updated_at: at })));
}

/** A note edit of a whole seeded handover (as the Receipts page does): field usage is recomputed from its time on. */
async function editOld(db: PostgresBackend, k: number) {
  const batch = `TF-B${String(1 + ((k * 7919) % BATCHES)).padStart(6, "0")}`;
  const events = (await pool.query("select * from events where batch_id = $1", [batch])).rows.map(text);
  await db.upsert("events", events.map((e) => ({ ...e, note: `edited ${k}` })));
}

interface Kept {
  rebuild: (opts?: { force?: boolean }) => Promise<void>;
  ready: () => Promise<boolean>;
  status: () => Promise<{ lastError: string }>;
  afterPiece: ((done: number, total: number) => Promise<void>) | null;
}
type Kind = "totals" | "summaries" | "receipts" | "fieldUsage";
const KINDS: Kind[] = ["totals", "summaries", "receipts", "fieldUsage"];
const NAMES: Record<Kind, string> = { totals: "event totals", summaries: "item summaries", receipts: "receipts", fieldUsage: "field usage" };
const KEYS: Record<Kind, number> = {
  totals: REBUILD_LOCKS.eventTotals, summaries: REBUILD_LOCKS.itemSummaries, receipts: REBUILD_LOCKS.receipts, fieldUsage: REBUILD_LOCKS.foCheckouts,
};
const KEY_NAME: Record<Kind, string> = { totals: "eventTotals", summaries: "itemSummaries", receipts: "receipts", fieldUsage: "foCheckouts" };

/**
 * Right after a rebuild was cut short: who holds its lock key, and whether any connection that ran it still holds
 * saves (a SHARE lock on events or items: only rebuild pieces take one; saves never do).
 */
async function leftHeld(kind: Kind, pids: number[]): Promise<{ key: number; shares: number }> {
  const key = await pool.query(
    `select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and objsubid = 1 and objid::text = $1
       and database = (select oid from pg_database where datname = current_database())`,
    [String(KEYS[kind])],
  );
  const shares = await pool.query(
    `select count(*)::int as n from pg_locks where pid = any($1) and locktype = 'relation' and granted and mode = 'ShareLock'
       and relation in ('events'::regclass, 'items'::regclass)`,
    [pids],
  );
  return { key: key.rows[0].n, shares: shares.rows[0].n };
}
const kept = (db: PostgresBackend, kind: Kind): Kept =>
  ({ totals: db.totals, summaries: db.summaries, receipts: db.receiptHeads, fieldUsage: db.fo })[kind] as unknown as Kept;
const allHooks = () => [a, b].flatMap((db) => KINDS.map((k) => kept(db, k)));

/** Ready for reads; the event totals also with their copies filled. */
async function isReady(db: PostgresBackend, kind: Kind): Promise<boolean> {
  if (!(await kept(db, kind).ready())) return false;
  return kind !== "totals" || (await db.totals.status()).copiesBuilt;
}

const since30 = (() => {
  const d = new Date(Date.now() + IST - 30 * 86_400_000).toISOString().slice(0, 10);
  return `${d}T00:00:00+05:30`;
})();
const sortJson = (rows: unknown[]) => rows.map((x) => JSON.stringify(x)).sort();
/** Newest/first event per item and per person: reads the item summaries answer when ready (checked below). */
const LATEST: [string, EventFilter, LatestOptions][] = [
  ["newest event per item", {}, { by: "time" }],
  ["newest recorded event per item", {}, { by: "seq" }],
  ["newest event per item for one FO", { people: ["TF-P1"] }, { by: "time" }],
];
for (const [name, f, o] of LATEST) assert.ok(summaryFor(f, o), `${name} is read from the item summaries when they are ready`);
const latestIds = (rows: Row[]) => rows.filter((e) => e.item_id.startsWith("TF-")).map((e) => `${e.item_id}>${e.event_id}`).sort();
/** What the dashboard, the Receipts page and field usage show, as stable values to compare. */
async function readPages(now: string): Promise<Record<string, unknown>> {
  const p = await r.receipts({ pool: { batchIds: [] }, limit: 50, offset: 0 });
  return {
    "dashboard all-time counts": sortJson(await r.countEvents({}, ["action"])),
    "dashboard 30-day counts": sortJson(await r.countEvents({ since: since30, actions: ["check_out", "receive"] }, ["item_type", "action"])),
    "receipts page": { total: p.total, rows: p.rows.map((h) => `${h.head.batch_id}|${h.items}`) },
    "field usage": sortJson((await r.foUse({ since: since30 }, now)).filter((u) => u.item_id.startsWith("TF-"))),
    ...Object.fromEntries(await Promise.all(LATEST.map(async ([name, f, o]) => [name, latestIds(await r.latestPerItem(f, o))]))),
    "rig field leaderboard": sortJson(await r.fieldBoard(RIGS)),
  };
}


/** Waits until `cond` holds (polled), failing after WAIT_MS. */
async function until(cond: () => boolean, what: string) {
  const deadline = performance.now() + WAIT_MS;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await sleep(10);
  }
}

async function scenario(failing: Kind) {
  const label = NAMES[failing];
  await markAllStale();
  const others = KINDS.filter((k) => k !== failing);
  watcher.reset();
  const pieces: Record<Kind, number> = { totals: 0, summaries: 0, receipts: 0, fieldUsage: 0 };
  const ended = new Set<Kind>();
  let failed = false;
  let retryPieces = 0;
  let retryEnded = false;
  let atOthersDone: { others: Record<string, boolean>; failedReady: boolean } | null = null;

  // First runs, all on `a`. The failing one throws after FAIL_AT pieces, once the others have got that far (so it
  // is cut short while they run); the others then pause there until the second start has got as far too.
  for (const k of KINDS) {
    kept(a, k).afterPiece = async () => {
      pieces[k]++;
      if (pieces[k] !== FAIL_AT) return;
      if (k === failing) {
        await until(() => others.every((o) => ended.has(o) || pieces[o] >= FAIL_AT), "the others to reach the failing piece");
        throw new Error(`test: ${label} rebuild cut short after ${FAIL_AT} pieces`);
      }
      await until(() => retryEnded || retryPieces >= FAIL_AT, `the second start of ${label} to get going`);
    };
  }
  // The second start, on `b` (another server process): it pauses after FAIL_AT pieces until the others are done,
  // and notes what is ready then.
  kept(b, failing).afterPiece = async () => {
    retryPieces++;
    if (retryPieces !== FAIL_AT) return;
    await until(() => others.every((o) => ended.has(o)), "the other rebuilds to finish");
    const o: Record<string, boolean> = {};
    for (const k of others) o[NAMES[k]] = await isReady(a, k);
    atOthersDone = { others: o, failedReady: await kept(a, failing).ready() };
  };

  const saves: TimedSave[] = [];
  const errors: string[] = [];
  let stop = false;
  const t0 = performance.now();
  const savers = Array.from({ length: SAVERS }, async (_, s) => {
    for (let k = s; !stop; k += SAVERS) {
      const kind = k % 2 ? "edit" : "new";
      const db = k % 2 ? a : b;
      const start = performance.now();
      try {
        await (kind === "new" ? newHandover(db, k) : editOld(db, k));
      } catch (err) {
        errors.push(`${kind}: ${msg(err)}`);
      }
      saves.push({ kind, start, ms: performance.now() - start });
      await sleep(20);
    }
  });

  let retryError = "";
  let afterFail: { ready: boolean; lastError: string; othersRunning: number; held: { key: number; shares: number } } | null = null;
  const firstRuns = KINDS.map((k) =>
    kept(a, k).rebuild({ force: true }).then(
      () => {
        ended.add(k);
        return "";
      },
      async (err) => {
        ended.add(k);
        if (k !== failing) return `${NAMES[k]}: ${msg(err)}`;
        failed = true;
        // The connections the cut-short run held saves on (seen by the watcher), checked before the second start.
        const pids = [...new Set(watcher.list().filter((h) => h.rebuild === KEY_NAME[failing]).map((h) => h.pid))];
        afterFail = {
          held: await leftHeld(failing, pids),
          ready: await kept(a, failing).ready(),
          lastError: (await kept(a, failing).status()).lastError,
          othersRunning: others.filter((o) => !ended.has(o)).length,
        };
        // As usable() does on the next read (here from the other process): not ready, so start a rebuild.
        await kept(b, failing).rebuild().catch((e) => (retryError = msg(e)));
        retryEnded = true;
        return "";
      },
    ),
  );
  let unexpected: string[];
  try {
    unexpected = (await Promise.all(firstRuns)).filter(Boolean);
    await until(() => retryEnded, `the second start of ${label} to finish`);
  } finally {
    stop = true;
    await Promise.all(savers);
    for (const h of allHooks()) h.afterPiece = null;
  }

  assert.ok(failed, `${label}: the first run failed part way as forced`);
  assert.deepEqual(unexpected, [], `the other rebuilds finished without an error (${label} cut short)`);
  const af = afterFail as unknown as { ready: boolean; lastError: string; othersRunning: number; held: { key: number; shares: number } };
  assert.equal(af.held.key, 0, `${label}'s lock key was let go when its rebuild was cut short`);
  assert.equal(af.held.shares, 0, `${label}'s rebuild holds no saves after it was cut short`);
  assert.equal(af.ready, false, `${label} is not marked ready after its rebuild was cut short`);
  assert.match(af.lastError, /cut short/, `${label}'s status reports the failure`);
  assert.equal(af.othersRunning, others.length, `the other three were still running when ${label} was cut short`);
  const at = atOthersDone as unknown as { others: Record<string, boolean>; failedReady: boolean } | null;
  assert.ok(at, `${label}'s second start was still part way when the other three finished`);
  for (const [name, ok] of Object.entries(at.others)) assert.ok(ok, `${name} ready once its rebuild finished (${label} cut short)`);
  assert.equal(at.failedReady, false, `${label} still not ready while its second start is part way`);
  assert.equal(retryError, "", `${label}'s second start finished without an error`);
  for (const k of KINDS) assert.ok(await isReady(a, k), `${NAMES[k]} ready at the end (${label} cut short)`);
  assert.deepEqual(errors, [], `saves failed while ${label} was cut short and run again`);

  const ms = saves.map((s) => s.ms).sort((x, y) => x - y);
  const worst = saves.reduce((w, s) => (s.ms > w.ms ? s : w));
  const holds = watcher.list();
  const longest = longestHold(holds);
  console.log(
    `     ${label} cut short after ${FAIL_AT} pieces, started again: ${saves.length} saves in ` +
      `${Math.round(performance.now() - t0)} ms, median ${Math.round(ms[Math.floor(ms.length / 2)])} ms, ` +
      `max ${Math.round(worst.ms)} ms (${worst.kind}); longest hold: ${longest ? describeHold(longest) : "none seen"}`,
  );
  const moments = slowMoments(saves, holds, SAVE_BOUND_MS);
  for (const m of moments) console.log(`     slow moment (over ${SAVE_BOUND_MS} ms): ${m.text}`);
  assert.ok(saves.length >= 10, `saves kept coming while ${label} was cut short and run again: ${saves.length}`);
  assert.ok(
    worst.ms <= SAVE_LIMIT_MS,
    `a save (${worst.kind}) waited ${Math.round(worst.ms)} ms (limit ${SAVE_LIMIT_MS} ms; ${label} cut short): ` +
      (moments.find((m) => m.saves.includes(worst))?.text ?? ""),
  );
  assert.ok(
    moments.length <= SLOW_MOMENTS_ALLOWED,
    `saves went over ${SAVE_BOUND_MS} ms at ${moments.length} separate moments (at most ${SLOW_MOMENTS_ALLOWED}; ` +
      `${label} cut short):\n  ${moments.map((m) => m.text).join("\n  ")}`,
  );

  // Nothing wrong marked ready: the rebuilt tables show what the events show.
  const now = nowIst();
  const fromTables = await readPages(now);
  await markAllStale();
  const fromEvents = await readPages(now);
  for (const name of Object.keys(fromEvents)) {
    assert.deepEqual(fromTables[name], fromEvents[name], `${name}: same from the rebuilt tables as from the events (${label} cut short)`);
  }
  console.log(`ok   ${label} cut short: stayed not ready while the others finished ready; started again it finished right`);
}

try {
  await watcher.start();
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches`);
  for (const k of KINDS) await scenario(k);
} finally {
  for (const h of allHooks()) h.afterPiece = null;
  await cleanup().catch((err) => console.error(`test-rebuild-fail: cleanup failed: ${err.message}`));
  await markAllStale().catch(() => undefined);
  await watcher.stop();
  await pool.end();
}
console.log("test-rebuild-fail: all passed");
