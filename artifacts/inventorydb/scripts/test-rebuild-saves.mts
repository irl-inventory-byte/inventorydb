// Saves while the full rebuilds of the kept tables run side by side (each has its own advisory key,
// rebuild-locks.ts), against a real Postgres (DATABASE_URL); skipped without one. Two runs:
//  1. receipts and field usage (src/lib/store/receipt-heads.ts, fo-checkouts.ts): both hold saves briefly per
//     piece (`lock table events, items in share mode`); the two kinds of piece share that lock, so they can run
//     back to back with no gap between them;
//  2. all four at once, adding the item summaries (item-summaries.ts: per-item locks, like saves, never the
//     table lock) and the event totals recount (event-totals.ts: a day per piece, holding saves with bounded
//     lock waits, then the copies filled and pruned) — what happens after a fresh database or a layout change.
// Each checks that a steady stream of saves (new handovers and note edits of old handovers, from several
// "server processes" at once) keeps getting through between the pieces: no save waits longer than SAVE_BOUND_MS
// (default 2000 ms, env TEST_SAVE_BOUND_MS overrides), however the pieces interleave. It also checks the
// rebuilds really overlapped (each finished pieces while all the others were still running) and that every
// kept table is ready afterwards.
//
// Seeds ~40,000 events in 20,000 batches over 45 days (enough for several receipts pieces and ~45 field usage
// pieces), written straight to the tables like a copy behind the app's back, so every kept table is marked
// stale. Test rows use ids starting with TR- and are removed at the end (the kept tables are left marked stale,
// which is what they are after rows are deleted behind the app's back; the scratch database is dropped anyway).
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuild-saves: skipped (no DATABASE_URL)");
  process.exit(0);
}
const SAVE_BOUND_MS = Number(process.env.TEST_SAVE_BOUND_MS || 2000);
const ITEMS = 4000;
const BATCHES = 20_000;
const SAVERS = 3;

const pool = createPool(process.env.DATABASE_URL);
// Two "server processes": the rebuilds are spread over both, saves come from both.
const a = new PostgresBackend(pool);
const b = new PostgresBackend(pool);

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (r: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanup() {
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
     select 'TR-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k % 4 + 1], 'in_stock', 'TR-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  // Two events per batch, one every ~194 s over 45 days, check-outs to an FO and returns alternating.
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TR-E' || bt || '-' || j, 'TR-B' || lpad(bt::text, 6, '0'), 'TR-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TR', 'TR-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tr@example.com', '', '', 'TR-P' || bt % 7, 'TR-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-10-20T00:00:00+05:30' + bt * interval '194 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await markAllStale();
  await pool.query("analyze events, items");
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
 * took over SAVE_BOUND_MS. Seeded with enough items (ITEMS) that the item summaries take more than a few pieces.
 */
async function scenario(label: string, which: Rebuild[], minPieces: number) {
  await markAllStale();
  const runs = which.map((r) => ({ r, start: 0, end: 0, pieces: [] as number[] }));
  // A rebuild that reaches its minPieces-th piece pauses (between pieces: nothing held but its rebuild key) until
  // every other one has got that far or ended, so the overlap does not depend on which rebuild happens to be
  // quickest on this machine; the pieces still interleave with each other and with the saves as they would.
  for (const x of runs) {
    x.r.setHook(async () => {
      x.pieces.push(performance.now());
      if (x.pieces.length !== minPieces) return;
      const until = performance.now() + 60_000;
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
  console.log(
    `     ${runs.map((x) => `${x.r.name} ${Math.round(x.end - x.start)} ms`).join(", ")}; pieces while all ran: ${counts}; ` +
      `${saves.length} saves (${during.length} while all ran) in ${Math.round(performance.now() - t0)} ms: ` +
      `median ${pct(50)} ms, p95 ${pct(95)} ms, max ${Math.round(worst.ms)} ms (${worst.kind})`,
  );
  assert.ok(
    worst.ms <= SAVE_BOUND_MS,
    `a save (${worst.kind}) waited ${Math.round(worst.ms)} ms while ${label} rebuilt (bound ${SAVE_BOUND_MS} ms)`,
  );
  console.log(`ok   no save over ${SAVE_BOUND_MS} ms while ${label} rebuilt side by side`);
}

try {
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches`);
  await scenario("receipts and field usage", [REBUILDS.receipts, REBUILDS.fieldUsage], 3);
  await scenario("all four kept tables", Object.values(REBUILDS), 3);
} finally {
  for (const r of Object.values(REBUILDS)) r.setHook(null);
  await cleanup().catch((err) => console.error(`test-rebuild-saves: cleanup failed: ${err.message}`));
  await markAllStale().catch(() => undefined);
  await pool.end();
}
console.log("test-rebuild-saves: all passed");
