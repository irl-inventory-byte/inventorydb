// Saves while the full rebuilds of the kept tables run side by side (each has its own advisory key,
// rebuild-locks.ts), against a real Postgres (DATABASE_URL); skipped without one. Two runs:
//  1. receipts and field usage (src/lib/store/receipt-heads.ts, fo-checkouts.ts): both hold saves briefly per
//     piece (`lock table events, items in share mode`); the two kinds of piece share that lock, so they can run
//     back to back with no gap between them;
//  2. all four at once, adding the item summaries (item-summaries.ts: per-item locks, like saves, never the
//     table lock) and the event totals recount (event-totals.ts: a day per piece, holding saves with bounded
//     lock waits, then the copies filled and pruned) — what happens after a fresh database or a layout change.
// Each checks that a steady stream of saves (new handovers and note edits of old handovers, from several
// "server processes" at once) keeps getting through between the pieces, however the pieces interleave: no save
// waits longer than 5 s, and saves over 2 s come in at most one separate moment per run, each printed with the
// rebuild holds behind it (save-waits.ts: limits, env overrides, and why one slow moment is tolerated). It also checks the
// rebuilds really overlapped (each finished pieces while all the others were still running) and that every
// kept table is ready afterwards. After the all-four run, every kept table's contents are compared with a
// from-scratch recount of the same events (kept-table-checks.ts, the per-table tests' checks): a save landing
// between pieces of two rebuilds must not leave a row wrong while the table says it is ready.
//
// Seeds ~40,000 events in 20,000 batches and 2,000 rig QC results over 45 days (enough for several pieces of each
// rebuild, sized by time at ~0.2 s of work), written straight to the tables like a copy behind the app's back, so every kept table is marked
// stale. Test rows use ids starting with TR- and are removed at the end (the kept tables are left marked stale,
// which is what they are after rows are deleted behind the app's back; the scratch database is dropped anyway).
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";
import { HoldWatcher, SAVE_LIMITS, SAVE_PHASE_WAIT_MS, assertSaveWaits, describeHold, longestHold } from "./save-waits";
import {
  foMatchesEvents,
  receiptSideTablesInStep,
  receiptsMatchEvents,
  summariesMatchEvents,
  totalsCopiesMatch,
  totalsMatchEvents,
} from "./kept-table-checks.js";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuild-saves: skipped (no DATABASE_URL)");
  process.exit(0);
}
const ITEMS = 4000;
const BATCHES = 20_000;
const SAVERS = 3;

const pool = createPool(process.env.DATABASE_URL);
// Two "server processes": the rebuilds are spread over both, saves come from both.
const a = new PostgresBackend(pool);
const b = new PostgresBackend(pool);
/** Which rebuilds hold saves, and for how long (its own connection, outside the pool). */
const watcher = new HoldWatcher(process.env.DATABASE_URL);

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (r: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanup() {
  await pool.query("delete from qc_checks where check_id like 'TR-%'");
  await pool.query("delete from events where event_id like 'TR-%'");
  await pool.query("delete from items where item_id like 'TR-%'");
}

/** Rows written behind the app's back: every kept table is marked stale (as move.ts does after a copy). */
async function markAllStale() {
  await EventTotals.markStale(pool);
  await ItemSummaries.markStale(pool);
  await ReceiptHeads.markStale(pool);
  await FoCheckouts.markStale(pool);
}

async function seed() {
  await pool.query(
    `insert into items (item_id, item_type, status, current_hub)
     select 'TR-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k / 2 % 4 + 1], 'in_stock', 'TR-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  // Items' types go in pairs (TR-I2, TR-I3 rigs, ...), so every type is both checked out and returned.
  // Two events per batch, one every ~194 s over 45 days, check-outs to an FO and returns from one alternating.
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TR-E' || bt || '-' || j, 'TR-B' || lpad(bt::text, 6, '0'), 'TR-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TR', 'TR-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tr@example.com', '',
       case when bt % 2 = 0 then '' else 'TR-P' || bt % 7 end, 'TR-P' || bt % 7, 'TR-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-10-20T00:00:00+05:30' + bt * interval '194 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  // QC results of rigs (for the rig leaderboard), spread over the same days.
  await pool.query(
    `insert into qc_checks (check_id, item_id, recorded_at, recorded_by, recorded_by_name, qc_status, comment)
     select 'TR-Q' || g, 'TR-I' || (g * 8 % ${ITEMS} + 2), to_char((timestamptz '2026-10-20T00:00:00+05:30' + g * interval '1931 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30', 'qc@example.com', 'QC TR',
       case when g % 3 = 0 then 'fail' else 'pass' end, ''
     from generate_series(1, 2000) g`,
  );
  await markAllStale();
  await pool.query("analyze events, items, qc_checks");
}

interface Save {
  kind: "new" | "edit";
  start: number;
  end: number;
  ms: number;
}

/** A new check-out of 1–3 test items (events, then the items: the same two transactions as a handover). */
async function newHandover(db: PostgresBackend, k: number) {
  const batch = `TR-N${k}-${Date.now()}`;
  const ids = [...new Set(Array.from({ length: 1 + (k % 3) }, (_, i) => `TR-I${((k * 7 + i * 13) % ITEMS) + 1}`))];
  const at = nowIst();
  const events: Row[] = ids.map((id, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: id, action: "check_out", from_person: "Hub",
    to_person: "Asha TR", hub: "TR-HUB", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "tr@example.com", note: "", from_id: "", to_id: "TR-P1", from_hub: "TR-HUB0",
  }));
  await db.append("events", events);
  await db.upsert("items", ids.map((id, i) => ({ item_id: id, status: "with_fo", current_holder: "TR-P1", last_event_id: events[i].event_id, updated_at: at })));
}

/** A note edit of a whole seeded handover (as the Receipts page does): field usage is recomputed from its time on. */
async function editOld(db: PostgresBackend, k: number) {
  const batch = `TR-B${String(1 + ((k * 7919) % BATCHES)).padStart(6, "0")}`;
  const events = (await pool.query("select * from events where batch_id = $1", [batch])).rows.map(text);
  await db.upsert("events", events.map((e) => ({ ...e, note: `edited ${k}` })));
}

interface Rebuild {
  name: string;
  run: () => Promise<void>;
  setHook: (fn: (() => Promise<void>) | null) => void;
}

const REBUILDS: Record<"receipts" | "fieldUsage" | "summaries" | "totals", Rebuild> = {
  receipts: {
    name: "receipts",
    run: () => a.receiptHeads.rebuild({ force: true }),
    setHook: (fn) => void (a.receiptHeads.afterPiece = fn),
  },
  fieldUsage: {
    name: "field usage",
    run: () => b.fo.rebuild({ force: true }),
    setHook: (fn) => void (b.fo.afterPiece = fn),
  },
  summaries: {
    name: "item summaries",
    run: () => a.summaries.rebuild({ force: true }),
    setHook: (fn) => void (a.summaries.afterPiece = fn),
  },
  totals: {
    name: "event totals",
    run: () => b.totals.rebuild({ force: true }),
    setHook: (fn) => void (b.totals.afterPiece = fn),
  },
};

/** Every kept table usable for reads again (the totals with their copies filled). */
async function assertAllReady(which: Rebuild[]) {
  const names = new Set(which.map((r) => r.name));
  if (names.has(REBUILDS.receipts.name)) assert.ok(await a.receiptHeads.ready(), "receipts ready after the rebuild");
  if (names.has(REBUILDS.fieldUsage.name)) assert.ok(await b.fo.ready(), "field usage ready after the rebuild");
  if (names.has(REBUILDS.summaries.name)) assert.ok(await a.summaries.ready(), "item summaries ready after the rebuild");
  if (names.has(REBUILDS.totals.name)) {
    assert.ok(await b.totals.ready(), "event totals ready after the rebuild");
    assert.ok((await b.totals.status()).copiesBuilt, "event totals' copies filled after the rebuild");
  }
}

/**
 * Runs `which` rebuilds at once (all forced; the kept tables are stale) with SAVERS saving throughout, then
 * checks: no rebuild or save failed, every rebuilt table is ready, the rebuilds overlapped (each finished at
 * least `minPieces` pieces while all of them were running, and at least 10 saves ran in that window), and no save
 * waited too long (assertSaveWaits). Seeded with enough items (ITEMS) that the item summaries take more than a few pieces.
 */
async function scenario(label: string, which: Rebuild[], minPieces: number) {
  await markAllStale();
  watcher.reset();
  const runs = which.map((r) => ({ r, start: 0, end: 0, pieces: [] as number[] }));
  // A rebuild that reaches its minPieces-th piece pauses (between pieces: nothing held but its rebuild key) until
  // every other one has got that far or ended, so the overlap does not depend on which rebuild happens to be
  // quickest on this machine; the pieces still interleave with each other and with the saves as they would.
  for (const x of runs) {
    x.r.setHook(async () => {
      x.pieces.push(performance.now());
      if (x.pieces.length !== minPieces) return;
      const until = performance.now() + SAVE_PHASE_WAIT_MS;
      while (performance.now() < until && runs.some((y) => !y.end && y.pieces.length < minPieces)) await sleep(10);
    });
  }
  const saves: Save[] = [];
  const errors: string[] = [];
  let stop = false;
  const t0 = performance.now();
  const rebuilds = runs.map((x) => {
    x.start = performance.now();
    return x.r.run().finally(() => {
      x.end = performance.now();
    });
  });
  const savers = Array.from({ length: SAVERS }, async (_, s) => {
    for (let k = s; !stop; k += SAVERS) {
      const kind = k % 2 ? "edit" : "new";
      const db = k % 2 ? a : b;
      const start = performance.now();
      try {
        await (kind === "new" ? newHandover(db, k) : editOld(db, k));
      } catch (err) {
        errors.push(`${kind}: ${err instanceof Error ? err.message : err}`);
      }
      const end = performance.now();
      saves.push({ kind, start, end, ms: end - start });
      await sleep(20);
    }
  });
  let done: PromiseSettledResult<void>[];
  try {
    done = await Promise.allSettled(rebuilds);
  } finally {
    stop = true;
    await Promise.all(savers);
    for (const x of runs) x.r.setHook(null);
  }
  const failed = done.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(failed.length, 0, `a rebuild failed (${label}): ${failed.map((f) => f.reason).join("; ")}`);
  assert.deepEqual(errors, [], `saves failed during the rebuilds (${label})`);
  await assertAllReady(which);

  // The rebuilds really ran at the same time: pieces of each finished while all of them were running.
  const both = [Math.max(...runs.map((x) => x.start)), Math.min(...runs.map((x) => x.end))];
  const inWindow = runs.map((x) => x.pieces.filter((t) => t > both[0] && t < both[1]).length);
  const counts = runs.map((x, i) => `${x.r.name} ${inWindow[i]}/${x.pieces.length}`).join(", ");
  runs.forEach((x, i) =>
    assert.ok(inWindow[i] >= minPieces, `${x.r.name} pieces while all ran (${label}): ${inWindow[i]} (want at least ${minPieces}; ${counts})`),
  );
  const during = saves.filter((s) => s.end > both[0] && s.start < both[1]);
  assert.ok(during.length >= 10, `saves while all rebuilds ran (${label}): ${during.length} (want at least 10)`);

  const ms = saves.map((s) => s.ms).sort((x, y) => x - y);
  const pct = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor((ms.length * p) / 100))]);
  const worst = saves.reduce((w, s) => (s.ms > w.ms ? s : w));
  const holds = watcher.list();
  const longest = longestHold(holds);
  console.log(
    `     ${runs.map((x) => `${x.r.name} ${Math.round(x.end - x.start)} ms`).join(", ")}; pieces while all ran: ${counts}; ` +
      `${saves.length} saves (${during.length} while all ran) in ${Math.round(performance.now() - t0)} ms: ` +
      `median ${pct(50)} ms, p95 ${pct(95)} ms, max ${Math.round(worst.ms)} ms (${worst.kind}); ` +
      `longest hold: ${longest ? describeHold(longest) : "none seen"}`,
  );
  assertSaveWaits(saves, holds, `${label} rebuilt`);
  console.log(
    `ok   no save over ${SAVE_LIMITS.limitMs} ms, at most ${SAVE_LIMITS.momentsAllowed} slow moment(s) over ` +
      `${SAVE_LIMITS.boundMs} ms, while ${label} rebuilt side by side`,
  );
}

/**
 * Every kept table equals a from-scratch recount of the events (all of them test rows, TR-): event totals (hourly)
 * and their copies; fo_checkouts, fo_use_days and spans; item_latest, item_person_latest and the rig board;
 * receipt heads (every column, item counts, filter choices for each login's item types) and their side tables.
 * Also checks each table has rows, so an empty comparison cannot pass.
 */
async function keptTablesMatchEvents(label: string) {
  for (const t of ["event_totals", "event_totals_all", "fo_checkouts", "fo_use_days", "fo_use_spans", "item_latest", "rig_board", "receipt_heads", "receipt_groups"]) {
    const n = (await pool.query(`select count(*)::int as n from ${t}`)).rows[0].n;
    assert.ok(n > 0, `${label}: ${t} has rows to compare`);
  }
  await totalsMatchEvents(pool, label);
  await totalsCopiesMatch(pool, label);
  console.log(`ok   ${label}: event totals and their copies equal a recount of the events`);
  await foMatchesEvents(pool, label, "TR-");
  console.log(`ok   ${label}: field usage (check-outs, day rows, spans) equals a recount of the events`);
  const people = [["TR-P1"], ["TR-P2", "TR-P3"], ["TR-P0", "TR-P6"]];
  const board = await summariesMatchEvents(a, pool, label, "TR-", people);
  console.log(`ok   ${label}: item summaries and the rig board (${board} rows) equal the events`);
  await receiptSideTablesInStep(pool, label);
  const ALL = 10_000_000;
  for (const itemTypes of [undefined, ["sd_card"], ["rig", "mobile"], ["power_bank"]]) {
    const scope = `${label} ${JSON.stringify(itemTypes)}`;
    const all = await receiptsMatchEvents(a, `${scope} receipts`, { itemTypes, pool: {}, limit: ALL, offset: 0 });
    assert.ok(all.total > 0, `${scope}: receipts to compare`);
    await receiptsMatchEvents(a, `${scope} receipts (dates)`, {
      itemTypes, pool: {}, since: "2026-01-01T00:00:00+05:30", until: "2100-01-01T00:00:00+05:30", limit: ALL, offset: 0,
    });
    await receiptsMatchEvents(a, `${scope} receipts (search)`, { itemTypes, pool: {}, text: "tr-n", limit: ALL, offset: 0 });
  }
  console.log(`ok   ${label}: receipts equal the events`);
}

try {
  await watcher.start();
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches`);
  await scenario("receipts and field usage", [REBUILDS.receipts, REBUILDS.fieldUsage], 3);
  await scenario("all four kept tables", Object.values(REBUILDS), 3);
  await keptTablesMatchEvents("after all four rebuilt alongside saves");
} finally {
  for (const r of Object.values(REBUILDS)) r.setHook(null);
  await cleanup().catch((err) => console.error(`test-rebuild-saves: cleanup failed: ${err.message}`));
  await markAllStale().catch(() => undefined);
  await watcher.stop();
  await pool.end();
}
console.log("test-rebuild-saves: all passed");
