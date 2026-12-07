// Receipt rows (src/lib/store/receipt-heads.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that the Receipts page gets the same receipts from the kept rows as straight from the events, for the
// real data and every login's item types, and that saves, edits, deletes, item type changes and concurrent
// saves of one batch keep the rows right. Test rows use ids starting with TT- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import type { ReceiptPage, ReceiptQuery } from "../src/lib/store/backend";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-receipts: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool);

const SCOPES: (string[] | undefined)[] = [
  undefined,
  ["sd_card", "rig", "mobile", "power_bank"],
  ["sd_card"],
  ["sd_card", "mobile"],
  ["rig"],
  ["power_bank", "mobile"],
  [],
];

const norm = (p: ReceiptPage) => ({
  total: p.total,
  rows: p.rows.map((r) => `${r.head.event_id}|${r.head.batch_id}|${r.items}`),
  groups: p.groups.map((g) => JSON.stringify(g)).sort(),
});

async function same(label: string, q: ReceiptQuery) {
  const kept = await a.receipts(q);
  const raw = await a.receiptsFromEvents(q);
  assert.deepEqual(norm(kept), norm(raw), `${label}: receipts differ from the events`);
  // Every column of the heads, too.
  assert.deepEqual(kept.rows.map((r) => r.head), raw.rows.map((r) => r.head), `${label}: head columns differ`);
  return kept;
}

const ev = (id: string, batch: string, item: string, seqMin: number, extra: Partial<Row> = {}): Row => ({
  event_id: id, batch_id: batch, item_id: item, action: "check_out", from_person: "Hub", to_person: "Asha TT",
  hub: "TT-HUB", status_after: "with_fo", occurred_at: `2026-01-01T10:${String(seqMin).padStart(2, "0")}:00+05:30`,
  recorded_at: "2026-01-01T10:00:00+05:30", recorded_by: "TT@Example.com", note: "tt note", from_id: "", to_id: "TT-P1",
  from_hub: "TT-HUB0", ...extra,
});
const item = (id: string, type: string): Row => ({ item_id: id, item_type: type, status: "in_stock", current_hub: "TT-HUB" });

async function cleanup() {
  const items = await pool.query("select item_id from items where item_id like 'TT-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TT-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
}

/** receipt_groups and receipt_search agree with receipt_heads (they are kept in the same statement). */
async function sideTablesInStep(label: string) {
  const keys = "type_bit, earlier, action, from_hub, hub, from_id, to_id, from_person, to_person";
  const groups = await pool.query(
    `select count(*)::int as n from (
       (select ${keys}, n from receipt_groups where n <> 0 except select ${keys}, count(*)::int from receipt_heads group by ${keys})
       union all
       (select ${keys}, count(*)::int from receipt_heads group by ${keys} except select ${keys}, n from receipt_groups)) x`,
  );
  assert.equal(groups.rows[0].n, 0, `${label}: receipt_groups out of step`);
  const search = await pool.query(
    `select count(*)::int as n from receipt_heads h full join receipt_search s using (batch_id, type_bit)
     where h.batch_id is null or s.batch_id is null`,
  );
  assert.equal(search.rows[0].n, 0, `${label}: receipt_search out of step`);
}

/** The TT batches, every scope and a few filters. */
async function sameTT(label: string) {
  await sideTablesInStep(label);
  for (const itemTypes of SCOPES) {
    const base = { itemTypes, pool: { batchIds: ["TT-B1", "TT-B2", "TT-B3", "TT-B4"] }, limit: 50, offset: 0 };
    await same(`${label} ${JSON.stringify(itemTypes)}`, { ...base, batchIds: base.pool.batchIds });
    await same(`${label} ${JSON.stringify(itemTypes)} text`, { ...base, batchIds: base.pool.batchIds, text: "tt-r" });
  }
  console.log(`ok   ${label}`);
}

try {
  await cleanup();
  await a.receiptHeads.rebuild({ force: true });
  assert.ok(await a.receiptHeads.ready(), "ready after a rebuild");

  // The real data: every scope, with the page's filters.
  const sample = await pool.query<{ batch_id: string; hub: string; from_hub: string; to_id: string; to_person: string; item_id: string; action: string; occurred_at: string }>(
    "select batch_id, hub, from_hub, to_id, to_person, item_id, action, occurred_at from events where batch_id <> '' order by _seq desc limit 1 offset 500",
  );
  const s = sample.rows[0];
  const someBatches = (await pool.query<{ batch_id: string }>("select distinct batch_id from events where batch_id <> '' limit 30")).rows.map((r) => r.batch_id);
  const filters: [string, Partial<ReceiptQuery>][] = [
    ["all", {}],
    ["page 3", { offset: 100 }],
    ["past the end", { offset: 10_000_000 }],
    ["action", { actions: [s?.action ?? "check_out"] }],
    ["dates", { since: "2026-01-01T00:00:00+05:30", until: (s?.occurred_at ?? "2026-06-01").slice(0, 10) + "T00:00:00+05:30" }],
    ["hub", { anyHubs: [s?.hub ?? "", s?.from_hub ?? ""] }],
    ["people", { people: [s?.to_id ?? ""] }],
    ["name", { names: [(s?.to_person ?? "").trim()] }],
    ["text item", { text: (s?.item_id ?? "x").slice(-4).toLowerCase() }],
    ["text batch", { text: (s?.batch_id ?? "x").slice(0, 8).toLowerCase() }],
    ["text short", { text: "a" }],
    ["batch ids", { batchIds: someBatches }],
    ["not batch ids", { notBatchIds: someBatches }],
    ["empty actions", { actions: [] }],
  ];
  for (const itemTypes of SCOPES) {
    for (const [label, f] of filters) {
      await same(`real ${JSON.stringify(itemTypes)} ${label}`, { itemTypes, pool: { notBatchIds: someBatches.slice(0, 5) }, limit: 50, offset: 0, ...f });
    }
    // Pages near the end are read from the other end.
    const total = (await a.receipts({ itemTypes, pool: { notBatchIds: someBatches.slice(0, 5) }, notBatchIds: someBatches.slice(0, 5), limit: 0, offset: 0 })).total;
    for (const offset of [Math.max(0, total - 30), Math.max(0, total - 50), Math.floor(total / 2) + 1]) {
      await same(`real ${JSON.stringify(itemTypes)} offset ${offset}`, {
        itemTypes, pool: { notBatchIds: someBatches.slice(0, 5) }, notBatchIds: someBatches.slice(0, 5), limit: 50, offset,
      });
    }
    await same(`real ${JSON.stringify(itemTypes)} deleted pool`, { itemTypes, pool: { batchIds: someBatches }, batchIds: someBatches, limit: 50, offset: 0 });
    await same(`real ${JSON.stringify(itemTypes)} no pool`, { itemTypes, pool: { batchIds: [] }, batchIds: someBatches, limit: 0, offset: 0 });
  }
  await sideTablesInStep("real data");
  console.log("ok   real data, every scope and filter");

  // A batch of several types: a rig first, then an SD card, a mobile and an item that is not in items yet.
  await a.append("items", [item("TT-R1", "rig"), item("TT-S1", "sd_card"), item("TT-M1", "mobile")]);
  await a.append("events", [
    ev("TT-E1", "TT-B1", "TT-R1", 1),
    ev("TT-E2", "TT-B1", "TT-S1", 2, { to_person: "Other TT" }),
    ev("TT-E3", "TT-B1", "TT-M1", 3),
    ev("TT-E4", "TT-B1", "TT-NEW", 4),
    ev("TT-E5", "TT-B2", "TT-S1", 5, { action: "receive" }),
  ]);
  await sameTT("saved");

  // The missing item is added afterwards (as a handover saves its new items), as a power bank.
  await a.append("items", [item("TT-NEW", "power_bank")]);
  await sameTT("item added after its events");

  // A receipt edit, and an event moved to another batch.
  await a.upsert("events", [ev("TT-E1", "TT-B1", "TT-R1", 1, { note: "edited" }), ev("TT-E3", "TT-B3", "TT-M1", 3)]);
  await sameTT("edited");

  // An item changes type; an event is deleted; an item is deleted with its history.
  await a.upsert("items", [item("TT-S1", "rig")]);
  await sameTT("item type changed");
  await a.deleteRow("events", "TT-E1");
  await sameTT("event deleted");
  await a.deleteItemAndHistory("TT-M1");
  await sameTT("item and history deleted");
  await a.deleteRow("items", "TT-NEW");
  await sameTT("item removed");

  // Many saves into one batch at once (two server processes): every event counted once.
  const b = new PostgresBackend(pool);
  await Promise.all(
    Array.from({ length: 16 }, (_, k) =>
      (k % 2 ? a : b).append("events", [ev(`TT-C${k}`, "TT-B4", k % 3 ? "TT-R1" : "TT-S1", k % 60)]),
    ),
  );
  await sameTT("concurrent saves");
  const four = await a.receipts({ pool: { batchIds: [] }, batchIds: ["TT-B4"], limit: 5, offset: 0 });
  assert.equal(four.rows[0]?.items, 16, "concurrent saves: 16 items in the batch");

  // Written behind the app's back: the page reads the events until a rebuild. Meanwhile the other kept tables'
  // rebuilds hold their locks (as during a long rebuild after publishing): the receipts rebuild must not wait
  // for them (each rebuild has its own lock key, rebuild-locks.ts).
  const keys = Object.values(REBUILD_LOCKS);
  assert.equal(new Set(keys).size, keys.length, "every rebuild has its own lock key");
  const others = await pool.connect();
  try {
    for (const [name, key] of Object.entries(REBUILD_LOCKS)) {
      if (name !== "receipts") await others.query("select pg_advisory_lock($1)", [key]);
    }
    await pool.query("delete from receipt_heads where batch_id = 'TT-B4'");
    await ReceiptHeads.markStale(pool);
    assert.equal(await a.receiptHeads.ready(), false, "stale after markStale");
    const fallback = await a.receipts({ pool: { batchIds: [] }, batchIds: ["TT-B4"], limit: 5, offset: 0 });
    assert.equal(fallback.rows[0]?.items, 16, "stale: read from the events");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      a.receiptHeads.rebuild(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("receipts rebuild waited for another rebuild's lock")), 60_000);
      }),
    ]).finally(() => clearTimeout(timer));
    assert.ok(await a.receiptHeads.ready(), "ready after the rebuild, while the other rebuilds hold their locks");
  } finally {
    await others.query("select pg_advisory_unlock_all()").catch(() => undefined);
    others.release();
  }
  await sameTT("rebuilt");
} finally {
  await cleanup();
  await pool.end();
}
console.log("test-receipts: all passed");
