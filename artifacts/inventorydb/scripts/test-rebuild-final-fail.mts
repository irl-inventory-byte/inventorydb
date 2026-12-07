// A kept-table rebuild cut short in a step after its last piece, against a real Postgres (DATABASE_URL); skipped
// without one. test-rebuild-fail.mts cuts the rebuilds short between pieces; this covers what runs after them:
//  - field usage: the swap of the side copies (inside its transaction), the filling of the spans before it starts
//    (right after the swap) and part way through it;
//  - event totals: the filling of the all-time / per-day copies part way through (several chunks), and the removal
//    of the copies' zero rows part way through (after the totals are marked ready);
//  - receipts: the recount of the filter groups (inside its transaction, after the old groups were deleted).
// For each step in turn, with saves flowing (new handovers and note edits of old ones), a tests-only hook (atStep)
// makes it fail once, and this checks:
//  1. what is marked ready then is right: the flags (days, spans, copies, receipts) are as expected, anything
//     half-done is switched off, and every page read (dashboard counts, receipts with their filter groups, field
//     usage over 30 days and over a year by item type) shows the same as straight from the events;
//  2. starting the rebuild again (from another "server process"; for the zero rows, the regular removal) finishes
//     the step: everything is ready, the long field usage reads use the spans again, and page reads match the events;
//  3. no save failed; no save waited longer than 5 s (env TEST_SAVE_LIMIT_MS) at any point, and saves over 2 s
//     (env TEST_SAVE_BOUND_MS) came in at most one separate moment per scenario (env TEST_SLOW_MOMENTS), each printed
//     with the rebuild holds behind it (save-waits.ts explains why: the shared test disk now and then stalls a
//     rebuild piece that holds saves, pushing one save past 2 s).
// Before each run the table it finishes is made wrong where the step mends it (spans, copies, groups), so a
// half-done step that was read would show different numbers. Test rows use ids starting with TL-, removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals, FIX_CHUNK } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";
import { HoldWatcher, assertSaveWaits, describeHold, longestHold, type TimedSave } from "./save-waits";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuild-final-fail: skipped (no DATABASE_URL)");
  process.exit(0);
}
const ITEMS = 2000;
const BATCHES = 10_000;
const SAVERS = 3;

const pool = createPool(process.env.DATABASE_URL);
// Watches the rebuild transactions that hold saves, from a connection of its own.
const watcher = new HoldWatcher(process.env.DATABASE_URL);
// Two "server processes": the first runs (which fail) and half the saves on `a`, the second starts and the other
// saves on `b`.
const a = new PostgresBackend(pool);
const b = new PostgresBackend(pool);
// Pages are read through a third that never starts any background work of its own.
const r = new PostgresBackend(pool);
for (const kept of [r.totals, r.summaries, r.receiptHeads, r.fo]) {
  (kept as unknown as { rebuild: () => Promise<void> }).rebuild = () => Promise.resolve();
}
Object.assign(r.totals, {
  fillCopies: () => Promise.resolve(),
  pruneZeroRows: () => Promise.resolve(0),
  startDueCheck: () => null,
});
const foSources: string[] = [];
r.fo.onRead = (source) => foSources.push(source);

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const dayStart = (daysAgo: number) => `${new Date(Date.now() + IST - daysAgo * 86_400_000).toISOString().slice(0, 10)}T00:00:00+05:30`;
const text = (row: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function cleanup() {
  await pool.query("delete from events where event_id like 'TL-%'");
  await pool.query("delete from items where item_id like 'TL-%'");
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
     select 'TL-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k % 4 + 1], 'in_stock', 'TL-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TL-E' || bt || '-' || j, 'TL-B' || lpad(bt::text, 6, '0'), 'TL-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TL', 'TL-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tl@example.com', '', '', 'TL-P' || bt % 7, 'TL-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-10-20T00:00:00+05:30' + bt * interval '388 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await markAllStale();
  await pool.query("analyze events, items");
  // Everything built once, so each scenario reruns only the rebuild it cuts short.
  await Promise.all([a.totals.rebuild({ force: true }), a.summaries.rebuild({ force: true }), a.receiptHeads.rebuild({ force: true }), a.fo.rebuild({ force: true })]);
}

/** A new check-out of 1–3 test items (events, then the items: the same two transactions as a handover). */
async function newHandover(db: PostgresBackend, k: number) {
  const batch = `TL-N${k}-${Date.now()}`;
  const ids = [...new Set(Array.from({ length: 1 + (k % 3) }, (_, i) => `TL-I${((k * 7 + i * 13) % ITEMS) + 1}`))];
  const at = nowIst();
  const events: Row[] = ids.map((id, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: id, action: "check_out", from_person: "Hub",
    to_person: "Asha TL", hub: "TL-HUB", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "tl@example.com", note: "", from_id: "", to_id: "TL-P1", from_hub: "TL-HUB0",
  }));
  await db.append("events", events);
  const items = (await pool.query("select * from items where item_id = any($1)", [ids])).rows.map(text);
  const byId = new Map(items.map((row) => [row.item_id, row]));
  await db.upsert("items", ids.map((id, i) => ({ ...byId.get(id)!, status: "with_fo", current_holder: "TL-P1", last_event_id: events[i].event_id, updated_at: at })));
}

/** A note edit of a whole seeded handover (as the Receipts page does). */
async function editOld(db: PostgresBackend, k: number) {
  const batch = `TL-B${String(1 + ((k * 7919) % BATCHES)).padStart(6, "0")}`;
  const events = (await pool.query("select * from events where batch_id = $1", [batch])).rows.map(text);
  await db.upsert("events", events.map((e) => ({ ...e, note: `edited ${k}` })));
}

/** Saves until stopped; returns each save's kind, start and duration (errors fail at stop). */
function startSavers() {
  const saves: TimedSave[] = [];
  const errors: string[] = [];
  let stop = false;
  const runs = Array.from({ length: SAVERS }, async (_, s) => {
    for (let k = s; !stop; k += SAVERS) {
      const t = performance.now();
      try {
        await (k % 2 ? editOld(k % 4 === 1 ? a : b, k) : newHandover(k % 4 === 0 ? a : b, k));
      } catch (err) {
        errors.push(msg(err));
      }
      saves.push({ kind: k % 2 ? "note edit" : "new handover", start: t, ms: performance.now() - t });
      await sleep(20);
    }
  });
  return {
    async stop(label: string) {
      stop = true;
      await Promise.all(runs);
      assert.deepEqual(errors, [], `no save failed (${label})`);
      assert.ok(saves.length >= 3, `saves kept coming (${label}): ${saves.length}`);
      return saves;
    },
  };
}

const STATE_TABLES = ["event_totals_state", "item_summary_state", "receipt_heads_state", "fo_checkouts_state"];
const sortJson = (rows: unknown[]) => rows.map((x) => JSON.stringify(x)).sort();
const TYPES = ["sd_card", "rig", "mobile", "power_bank"];
/** What the dashboard, the Receipts page and field usage show, as stable values to compare. */
async function readPages(now: string): Promise<Record<string, unknown>> {
  const p = await r.receipts({ pool: {}, limit: 50, offset: 0 });
  const rigs = await r.receipts({ pool: {}, itemTypes: ["rig"], actions: ["check_out"], limit: 20, offset: 0 });
  const tl = (rows: { item_id: string }[]) => sortJson(rows.filter((u) => u.item_id.startsWith("TL-")));
  return {
    "dashboard all-time counts": sortJson(await r.countEvents({}, ["action"])),
    "dashboard all-time counts by hub": sortJson(await r.countEvents({}, ["action", "hub", "item_type"])),
    "dashboard 30-day counts by receiver": sortJson(await r.countEvents({ since: dayStart(30), actions: ["check_out", "receive"] }, ["item_type", "action", "to_id"])),
    "receipts page": { total: p.total, rows: p.rows.map((h) => `${h.head.batch_id}|${h.items}`), groups: sortJson(p.groups) },
    "receipts page, rig check-outs": { total: rigs.total, rows: rigs.rows.map((h) => `${h.head.batch_id}|${h.items}`), groups: sortJson(rigs.groups) },
    "field usage 30 days": tl(await r.foUse({ since: dayStart(30) }, now)),
    "field usage of rigs over a year": tl(await r.foUse({ since: dayStart(365), until: dayStart(-1), itemTypes: ["rig"] }, now)),
    "field usage of every type over a year": tl(await r.foUse({ since: dayStart(365), until: dayStart(-1), itemTypes: TYPES }, now)),
  };
}

/**
 * Page reads from the tables as they are marked now, against the same reads straight from the events (every kept
 * table marked stale for those, then their state rows put back). Saves must be stopped. Returns the field usage
 * sources the table reads used.
 */
async function compareWithEvents(label: string): Promise<string[]> {
  const states = await Promise.all(STATE_TABLES.map(async (t) => (await pool.query(`select * from ${t} where id = 1`)).rows[0]));
  const now = nowIst();
  foSources.length = 0;
  const fromTables = await readPages(now);
  const used = [...foSources];
  await markAllStale();
  try {
    const fromEvents = await readPages(now);
    for (const name of ["receipts page", "receipts page, rig check-outs"]) {
      const g = (fromEvents[name] as { groups: unknown[] }).groups;
      assert.ok(g.length > 0, `${name}: the filter choices compared are not empty (${label})`);
    }
    assert.ok((fromEvents["field usage of rigs over a year"] as unknown[]).length > 0, `year-long rig field usage compared is not empty (${label})`);
    for (const name of Object.keys(fromEvents)) {
      assert.deepEqual(fromTables[name], fromEvents[name], `${name}: same from the tables as from the events (${label})`);
    }
  } finally {
    for (const [i, t] of STATE_TABLES.entries()) {
      if (!states[i]) continue;
      const cols = Object.keys(states[i]).map((c) => `"${c}"`).join(", ");
      await pool.query(`update ${t} set (${cols}) = (select ${cols} from json_populate_record(null::${t}, $1::json)) where id = 1`, [JSON.stringify(states[i])]);
    }
  }
  return used;
}

interface Flags {
  ready: boolean;
  extra: Record<string, boolean>;
}
type Kind = "totals" | "receipts" | "fieldUsage";
interface Scenario {
  kind: Kind;
  step: string;
  label: string;
  /** Make wrong what the step mends (after the table is marked stale, before saves start). */
  spoil: () => Promise<void>;
  /** Whether the first run's promise rejects (the zero rows' removal failing is only logged). */
  rejects: boolean;
  /** Flags right after the failure. */
  afterFail: Flags;
  /** Extra checks right after the failure (saves stopped). */
  checkAfterFail?: () => Promise<void>;
  /** Starting it again. */
  again: () => Promise<unknown>;
  checkAfterAgain?: () => Promise<void>;
}

async function flags(kind: Kind): Promise<Flags> {
  if (kind === "totals") {
    const st = await r.totals.status();
    return { ready: st.ready, extra: { copies: st.copiesBuilt } };
  }
  if (kind === "receipts") return { ready: await r.receiptHeads.ready(), extra: {} };
  const st = await pool.query<{ days: boolean; spans: boolean; nxt: boolean }>(
    `select gen = built_gen and days_v2 as days, gen = built_gen and days_v2 and spans_gen = gen as spans,
       next_gen = gen as nxt from fo_checkouts_state where id = 1`,
  );
  return { ready: st.rows[0].days, extra: { spans: st.rows[0].spans, "side copies": st.rows[0].nxt } };
}
const keptOf = (db: PostgresBackend, kind: Kind) =>
  ({ totals: db.totals, receipts: db.receiptHeads, fieldUsage: db.fo })[kind] as unknown as {
    rebuild: (opts?: { force?: boolean }) => Promise<void>;
    status: () => Promise<{ lastError: string }>;
    atStep: ((step: string) => Promise<void>) | null;
  };

const COPY_TABLES = ["event_totals_all", "event_totals_hubs_all", "event_totals_days_from", "event_totals_days_to"];
const zeroRows = async () => {
  let n = 0;
  for (const t of COPY_TABLES) n += Number((await pool.query(`select count(*) as n from ${t} where n = 0`)).rows[0].n);
  return n;
};
/** The spoiled field usage spans: wrong use counts on every test item's span rows. */
const spoilSpans = async () => {
  await pool.query("update fo_use_spans set uses = uses + 7 where item_id like 'TL-%'");
};
const longReadsUseSpans = async (label: string) => {
  const used = await compareWithEvents(`${label}, started again`);
  assert.ok(used.includes("spans"), `the year-long field usage reads use the spans again (${label}): ${used.join(", ")}`);
};
const longReadsSkipSpans = async (label: string) => {
  const used = await compareWithEvents(`${label}, right after the failure`);
  assert.ok(!used.includes("spans"), `no field usage read uses the half-filled spans (${label}): ${used.join(", ")}`);
};

const SCENARIOS: Scenario[] = [
  {
    kind: "fieldUsage", step: "swap", label: "field usage swap of the side copies",
    spoil: spoilSpans, rejects: true,
    // Rolled back: the live tables stay stale, the complete side copies answer reads, spans stay off.
    afterFail: { ready: false, extra: { spans: false, "side copies": true } },
    checkAfterFail: () => longReadsSkipSpans("swap"),
    again: () => b.fo.rebuild(),
    checkAfterAgain: () => longReadsUseSpans("swap"),
  },
  {
    kind: "fieldUsage", step: "spans", label: "field usage spans, right after the swap",
    spoil: spoilSpans, rejects: true,
    afterFail: { ready: true, extra: { spans: false, "side copies": false } },
    checkAfterFail: () => longReadsSkipSpans("spans not started"),
    again: () => b.fo.rebuild(),
    checkAfterAgain: () => longReadsUseSpans("spans not started"),
  },
  {
    kind: "fieldUsage", step: "spans piece", label: "field usage spans, part way",
    spoil: spoilSpans, rejects: true,
    afterFail: { ready: true, extra: { spans: false, "side copies": false } },
    checkAfterFail: async () => {
      const left = await pool.query("select count(distinct item_id) as n from fo_use_spans where item_id like 'TL-%' and uses >= 7");
      assert.ok(Number(left.rows[0].n) > 0, "some test items' spans were still the spoiled ones when the fill failed");
      await longReadsSkipSpans("spans part way");
    },
    again: () => b.fo.rebuild(),
    checkAfterAgain: () => longReadsUseSpans("spans part way"),
  },
  {
    kind: "totals", step: "copies chunk", label: "event totals copies, part way through their fill",
    // Every copy row off by 3: the fill after the recount has all of them to mend, in many small chunks.
    spoil: async () => {
      for (const t of COPY_TABLES) await pool.query(`update ${t} set n = n + 3`);
    },
    rejects: true,
    afterFail: { ready: false, extra: { copies: false } },
    again: () => b.totals.rebuild(),
  },
  {
    kind: "totals", step: "prune chunk", label: "event totals zero rows, part way through their removal",
    // Rows at n = 0 in every copy (as edits leave them): harmless to the counts, removed after the totals are ready.
    spoil: async () => {
      for (const t of COPY_TABLES) {
        await pool.query(
          `insert into ${t} select (x).* from (
             select json_populate_record(c, json_build_object('action', 'tl_zero_' || k, 'n', 0)) as x
             from (select c, row_number() over () as k from ${t} c limit 30) y) z
           on conflict do nothing`,
        );
      }
      // More than one removal chunk (FIX_CHUNK.rows), so the failure after the first lands part way.
      assert.ok((await zeroRows()) > 3 * FIX_CHUNK.rows, `zero rows added to the copies: ${await zeroRows()}`);
    },
    rejects: false,
    afterFail: { ready: true, extra: { copies: true } },
    checkAfterFail: async () => assert.ok((await zeroRows()) > 0, "some zero rows were left when their removal failed"),
    again: () => b.totals.pruneZeroRows(),
    checkAfterAgain: async () => assert.equal(await zeroRows(), 0, "the next removal took every zero row"),
  },
  {
    kind: "receipts", step: "groups", label: "receipts filter groups recount",
    spoil: () => pool.query("update receipt_groups set n = n + 2").then(() => undefined),
    rejects: true,
    afterFail: { ready: false, extra: {} },
    checkAfterFail: async () => {
      // Cut short before mending anything: the old (spoiled) groups are still there, unused while not ready.
      const g = await pool.query("select count(*) as n from receipt_groups");
      assert.ok(Number(g.rows[0].n) > 0, "the groups are still there after the failed recount");
    },
    again: () => b.receiptHeads.rebuild(),
  },
];

async function scenario(s: Scenario) {
  const markStale = { totals: EventTotals.markStale, receipts: ReceiptHeads.markStale, fieldUsage: FoCheckouts.markStale }[s.kind];
  await markStale(pool);
  await s.spoil();
  watcher.reset();
  let thrown = false;
  keptOf(a, s.kind).atStep = async (step) => {
    if (step !== s.step || thrown) return;
    thrown = true;
    throw new Error(`test: cut short at ${s.step}`);
  };
  let savers = startSavers();
  let firstError = "";
  try {
    await keptOf(a, s.kind).rebuild({ force: true }).catch((err) => (firstError = msg(err)));
  } finally {
    keptOf(a, s.kind).atStep = null;
  }
  const first = await savers.stop(`${s.label} failing`);
  assert.ok(thrown, `${s.label}: the step ran and failed as forced`);
  if (s.rejects) {
    assert.match(firstError, /cut short/, `${s.label}: the rebuild reports the failure`);
    assert.match((await keptOf(a, s.kind).status()).lastError, /cut short/, `${s.label}: its status shows the failure`);
  } else assert.equal(firstError, "", `${s.label}: the rebuild itself finished (the failure is only logged)`);
  assert.deepEqual(await flags(s.kind), s.afterFail, `${s.label}: what is marked ready right after the failure`);
  await s.checkAfterFail?.();
  await compareWithEvents(`${s.label}, right after the failure`);

  savers = startSavers();
  let againError = "";
  await s.again().catch((err) => (againError = msg(err)));
  const second = await savers.stop(`${s.label} started again`);
  assert.equal(againError, "", `${s.label}: started again it finished without an error`);
  const done = await flags(s.kind);
  assert.ok(done.ready && Object.entries(done.extra).every(([k, v]) => v === (k !== "side copies")), `${s.label}: all ready after it was started again: ${JSON.stringify(done)}`);
  await s.checkAfterAgain?.();
  await compareWithEvents(`${s.label}, started again`);
  const saves = [...first, ...second];
  const holds = watcher.list();
  const worst = saves.reduce((w, x) => (x.ms > w.ms ? x : w));
  const longest = longestHold(holds);
  assertSaveWaits(saves, holds, s.label);
  console.log(
    `ok   ${s.label} cut short: right numbers marked ready, half-done parts off; started again it finished right ` +
      `(saves: ${first.length} then ${second.length}, slowest ${Math.round(worst.ms)} ms (${worst.kind}); ` +
      `longest hold: ${longest ? describeHold(longest) : "none seen"})`,
  );
}

const chunk = FIX_CHUNK.rows;
try {
  await watcher.start();
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches, every kept table built`);
  // Small chunks, so the copies' fill and the zero rows' removal take several (a failure lands part way).
  FIX_CHUNK.rows = 5;
  for (const s of SCENARIOS) await scenario(s);
} finally {
  FIX_CHUNK.rows = chunk;
  for (const db of [a, b]) for (const k of ["totals", "receipts", "fieldUsage"] as Kind[]) keptOf(db, k).atStep = null;
  await cleanup().catch((err) => console.error(`test-rebuild-final-fail: cleanup failed: ${err.message}`));
  await markAllStale().catch(() => undefined);
  await watcher.stop();
  await pool.end();
}
console.log("test-rebuild-final-fail: all passed");
