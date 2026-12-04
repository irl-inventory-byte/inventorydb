// Event totals (src/lib/store/event-totals.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that every kind of save keeps both totals tables equal to the events, also while a rebuild runs,
// and that an hourly repair and a rebuild running at the same time (two server processes) count each event once.
// Test rows use ids starting with TT- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals, TOTAL_TABLES, typeSql } from "../src/lib/store/event-totals";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-event-totals: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // two "server processes" sharing the database
const b = new PostgresBackend(pool);

// An IST hour from yesterday (inside checkRecent's two-day window).
const IST = 5.5 * 3600_000;
const HOUR = new Date(Date.now() + IST - 30 * 3600_000).toISOString().slice(0, 13);
const at = (min: number) => `${HOUR}:${String(min).padStart(2, "0")}:00+05:30`;
const NEXT = new Date(Date.parse(`${HOUR}:00:00+05:30`) + 3600_000 + IST).toISOString().slice(0, 13);

const ev = (id: string, item: string, extra: Partial<Row> = {}): Row => ({
  event_id: id, batch_id: `TT-B-${id}`, item_id: item, action: "check_out", from_person: "Hub", to_person: "Asha",
  hub: "TT-HUB", status_after: "with_fo", occurred_at: at(10), recorded_at: at(10), recorded_by: "TT@Example.com",
  note: "", from_id: "", to_id: "TT-P1", from_hub: "TT-HUB0", ...extra,
});
const item = (id: string, type: string): Row => ({ item_id: id, item_type: type, status: "in_stock", current_hub: "TT-HUB" });

/** Both totals tables equal the events of [HOUR, NEXT), per group of every column they keep. */
async function same(label: string) {
  for (const { table, cols } of TOTAL_TABLES) {
    const src: Record<string, string> = {
      item_type: `(case when i.item_id is null then '' else ${typeSql("i")} end)`,
      recorded_by: "lower(e.recorded_by)",
    };
    const list = cols.join(", ");
    const raw = cols.map((c) => `${src[c] ?? `e.${c}`} as ${c}`).join(", ");
    const res = await pool.query(
      `with r as (select ${raw}, count(*)::bigint as n from events e left join items i on i.item_id = e.item_id
                  where e.occurred_at >= $1 and e.occurred_at < $2 group by ${cols.map((_, i) => i + 1).join(", ")}),
            t as (select ${list}, sum(n)::bigint as n from ${table} where hour = $3 group by ${list} having sum(n) <> 0)
       select count(*)::int as bad from r full join t using (${list}) where coalesce(r.n, 0) <> coalesce(t.n, 0)`,
      [`${HOUR}:00:00+05:30`, `${NEXT}:00:00+05:30`, HOUR],
    );
    assert.equal(res.rows[0].bad, 0, `${label}: ${table} differs from the events in ${res.rows[0].bad} groups`);
  }
  console.log(`ok   ${label}`);
}

async function cleanup() {
  const items = await pool.query("select item_id from items where item_id like 'TT-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TT-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
}

/** A handover as the app saves it (store.commitBatch): events first, then the new items. */
async function save(k: number) {
  await a.append("events", [ev(`TT-S${k}`, `TT-N${k}`, { occurred_at: at(k % 60) })]);
  await a.append("items", [item(`TT-N${k}`, k % 2 ? "rig" : "mobile")]);
  // ...and a receipt edit of that event (moves it to another hub and person).
  await a.upsert("events", [ev(`TT-S${k}`, `TT-N${k}`, { occurred_at: at(k % 60), hub: "TT-HUB2", to_id: "TT-P2" })]);
}

try {
  await cleanup();
  await a.totals.rebuild({ force: true });
  await same("start");

  // Single saves of every kind.
  await a.append("events", [ev("TT-1", "TT-I1"), ev("TT-2", "TT-I1", { occurred_at: at(20) })]);
  await same("events saved before their item exists");
  await a.append("items", [item("TT-I1", "rig")]);
  await same("item added after its events");
  await a.upsert("events", [ev("TT-1", "TT-I1", { hub: "TT-HUB9", recorded_by: "tt@example.com" })]);
  await same("event edited");
  await a.upsert("items", [item("TT-I1", "power_bank")]);
  await same("item type changed");
  await a.deleteRow("events", "TT-2");
  await same("event deleted");
  await a.deleteRow("items", "TT-I1");
  await same("item deleted, its events kept");

  // Saves (new items, receipt edits) while a full rebuild runs: none may fail, and totals still match.
  const rebuilding = b.totals.rebuild({ force: true });
  const saves = Array.from({ length: 12 }, (_, k) => save(k));
  const results = await Promise.allSettled([rebuilding, ...saves]);
  const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(failed.length, 0, `saves or rebuild failed during a rebuild: ${failed.map((f) => f.reason).join("; ")}`);
  assert.ok(await a.totals.ready(), "totals ready after the rebuild");
  await same("saves during a rebuild");

  // An hourly repair and a rebuild at the same time, in two processes: each event counted once.
  await pool.query("update event_totals set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_hubs set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals_hubs where hour = $1 limit 1)", [HOUR]);
  const [repaired] = await Promise.all([a.totals.checkRecent(), b.totals.rebuild({ force: true }), save(40)]);
  console.log(`     repair recounted: ${repaired.join(", ") || "(skipped: the rebuild held the lock)"}`);
  await same("repair and rebuild at the same time");
  // The other order: the repair has the lock first, the rebuild waits for it.
  await pool.query("update event_totals set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_hubs set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals_hubs where hour = $1 limit 1)", [HOUR]);
  const repairing = a.totals.checkRecent();
  await new Promise((r) => setTimeout(r, 30));
  const [repairedFirst] = await Promise.all([repairing, b.totals.rebuild({ force: true }), save(41)]);
  console.log(`     repair recounted: ${repairedFirst.join(", ") || "(none)"}`);
  await same("repair first, rebuild waiting");
  const again = await a.totals.checkRecent();
  assert.deepEqual(again, [], "nothing left to repair");
} finally {
  await cleanup();
  await same("cleaned up");
  await pool.end();
}
console.log("test-event-totals: all passed");
