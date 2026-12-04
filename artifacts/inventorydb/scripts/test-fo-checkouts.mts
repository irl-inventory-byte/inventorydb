// FO check-out rows (src/lib/store/fo-checkouts.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that every kind of save keeps fo_checkouts equal to the FO check-outs worked out from the events
// (including concurrent saves of one item and saves during a rebuild), and that field usage and each item's
// latest FO check-out read from the table give the same answers as from the events.
// Test rows use ids starting with TF- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { FO_COLS, FoCheckouts } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-fo-checkouts: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // two "server processes" sharing the database
const b = new PostgresBackend(pool);

const DAY = "2026-11-1";
const at = (d: number, h: number, m = 0) => `${DAY}${d}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+05:30`;
let n = 0;
const ev = (item: string, action: string, time: string, extra: Partial<Row> = {}): Row => ({
  event_id: `TF-E${++n}`, batch_id: `TF-B${n}`, item_id: item, action, from_person: "Hub", to_person: "Asha",
  hub: "TF-HUB", status_after: action === "check_out" ? "with_fo" : "in_stock", occurred_at: time, recorded_at: time,
  recorded_by: "tf@example.com", note: "", from_id: "", to_id: "TF-P1", from_hub: "TF-HUB0", ...extra,
});
const item = (id: string, type = "sd_card"): Row => ({ item_id: id, item_type: type, status: "in_stock", current_hub: "TF-HUB" });

/** fo_checkouts rows of the test items equal what the events say, column by column. */
async function same(label: string) {
  const cols = FO_COLS.join(", ");
  const res = await pool.query(
    `with want as (
       select c.event_id, c.item_id, c.occurred_at, c._seq as seq, c.to_id, c.to_person, c.hub, c.from_hub,
         nx.occurred_at as next_at, nx._seq as next_seq
       from events c left join lateral (
         select n.occurred_at, n._seq from events n
         where n.item_id = c.item_id and n.action <> 'correct' and (n.occurred_at, n._seq) > (c.occurred_at, c._seq)
         order by n.occurred_at, n._seq limit 1) nx on true
       where c.event_id like 'TF-%' and c.action = 'check_out' and c.status_after = 'with_fo'),
     have as (select ${cols} from fo_checkouts where event_id like 'TF-%')
     select count(*)::int as bad from (
       (select * from want except all select * from have) union all (select * from have except all select * from want)) d`,
  );
  assert.equal(res.rows[0].bad, 0, `${label}: fo_checkouts differs from the events in ${res.rows[0].bad} rows`);
  // fo_use_days of the test items equal fo_checkouts added up per day, item, FO and hub.
  const days = await pool.query(
    `with want as (
       select substr(occurred_at, 1, 10) as day, item_id, to_id, to_person, hub, from_hub, count(*)::int as uses,
         coalesce(sum(case when next_at is null then 0 else greatest(0, extract(epoch from (next_at::timestamptz - occurred_at::timestamptz))) end), 0)::float8 as secs
       from fo_checkouts where item_id like 'TF-%' group by 1, 2, 3, 4, 5, 6),
     have as (select day, item_id, to_id, to_person, hub, from_hub, uses, secs from fo_use_days where item_id like 'TF-%' and uses <> 0)
     select count(*)::int as bad from (
       (select * from want except all select * from have) union all (select * from have except all select * from want)) d`,
  );
  assert.equal(days.rows[0].bad, 0, `${label}: fo_use_days differs from fo_checkouts in ${days.rows[0].bad} rows`);
  console.log(`ok   ${label}`);
}

async function cleanup() {
  const items = await pool.query("select item_id from items where item_id like 'TF-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TF-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
}

try {
  await cleanup();
  await a.fo.rebuild({ force: true });
  await same("start");

  await a.append("items", [item("TF-I1"), item("TF-I2", "rig")]);
  const e1 = ev("TF-I1", "check_out", at(1, 10));
  await a.append("events", [e1]);
  await same("FO check-out, still out");
  await a.append("events", [ev("TF-I1", "receive", at(3, 10)), ev("TF-I1", "check_out", at(4, 9), { to_id: "TF-P2" })]);
  await same("returned and out again");
  await a.append("events", [ev("TF-I1", "correct", at(2, 0))]);
  await same("a correction in between does not end a check-out");
  const late = ev("TF-I1", "check_out", at(2, 12), { status_after: "traveling" });
  await a.append("events", [late]);
  await same("a backdated movement ends the check-out earlier");
  await a.upsert("events", [{ ...late, occurred_at: at(5, 0) }]);
  await same("that movement's time edited");
  await a.upsert("events", [{ ...late, occurred_at: at(5, 0), item_id: "TF-I2" }]);
  await same("that movement moved to another item");
  await a.upsert("events", [{ ...e1, status_after: "traveling" }]);
  await same("an FO check-out edited into another kind");
  await a.upsert("events", [{ ...e1, status_after: "with_fo", hub: "TF-HUB7" }]);
  await same("and back, at another hub");
  await a.deleteRow("events", e1.event_id);
  await same("an FO check-out deleted");
  // Same time twice: insertion order decides which is next.
  await a.append("events", [ev("TF-I2", "check_out", at(6, 8)), ev("TF-I2", "receive", at(6, 8))]);
  await same("two events at the same time");

  // Concurrent saves of one item (each its own transaction), interleaved in time.
  await Promise.all(
    Array.from({ length: 16 }, (_, k) =>
      (k % 2 ? b : a).append("events", [ev("TF-I3", k % 3 ? "check_out" : "receive", at(7, k % 8, k))]),
    ),
  );
  await same("concurrent saves of one item");

  // Concurrent edits of the same events (one not stored yet): moved earlier / later in time and between items.
  const moving = ev("TF-I7", "check_out", at(5, 12));
  const fresh = ev("TF-I7", "check_out", at(5, 14));
  await a.append("events", [moving, ev("TF-I7", "receive", at(5, 13)), ev("TF-I8", "receive", at(4, 1))]);
  for (let round = 0; round < 6; round++) {
    await Promise.all(
      Array.from({ length: 8 }, (_, k) => {
        const item = k % 3 === 0 ? "TF-I8" : "TF-I7";
        const time = at(3 + (k % 4), (k * 5 + round) % 24);
        const db = k % 2 ? b : a;
        return Promise.all([
          db.upsert("events", [{ ...moving, item_id: item, occurred_at: time }]),
          db.upsert("events", [{ ...fresh, item_id: item, occurred_at: at(4 + (k % 3), k) }]),
          k === 7 ? db.deleteRow("events", fresh.event_id) : Promise.resolve(),
        ]);
      }),
    );
    await same(`concurrent edits of the same events, round ${round + 1}`);
  }

  // Saves while a full rebuild runs: nothing fails and the rows still match.
  const rebuilding = b.fo.rebuild({ force: true });
  const saves = Array.from({ length: 10 }, (_, k) => a.append("events", [ev(`TF-I${4 + (k % 3)}`, "check_out", at(8, k))]));
  const results = await Promise.allSettled([rebuilding, ...saves]);
  const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(failed.length, 0, `saves or rebuild failed: ${failed.map((f) => f.reason).join("; ")}`);
  assert.ok(await a.fo.ready(), "ready after the rebuild");
  await same("saves during a rebuild");

  // Reads from the table give the same answers as from the events.
  await a.append("items", [item("TF-I3"), item("TF-I4", "mobile")]);
  const now = at(9, 12);
  const filters = [
    { since: at(1, 0), until: at(9, 0) },
    { since: at(4, 0), until: at(8, 5), toIds: ["TF-P2"] },
    { since: at(1, 0), anyHubs: ["TF-HUB7", "TF-HUB0"], itemTypes: ["sd_card"] },
    { itemIds: ["TF-I3"] },
    // whole IST days: read from the day totals plus the open check-outs
    { since: `${DAY}1T00:00:00+05:30`, until: `${DAY}9T00:00:00+05:30` },
    { since: `${DAY}4T00:00:00+05:30`, until: `${DAY}8T00:00:00+05:30`, toIds: ["TF-P2", "TF-P1"], itemTypes: ["sd_card", "rig"] },
    { until: `${DAY}7T00:00:00+05:30`, anyHubs: ["TF-HUB7"] },
  ];
  const sortRows = <T,>(l: T[]) => [...l].sort((x, y) => String((x as { item_id: string }).item_id).localeCompare((y as { item_id: string }).item_id));
  for (const f of filters) {
    const fromTable = sortRows((await a.foUse(f, now)).filter((r) => r.item_id.startsWith("TF-")));
    await FoCheckouts.markStale(pool);
    const fromEvents = sortRows((await a.foUse(f, now)).filter((r) => r.item_id.startsWith("TF-")));
    assert.deepEqual(fromTable, fromEvents, `foUse ${JSON.stringify(f)}`);
    const fo = { actions: ["check_out"], statuses: ["with_fo"], ...f };
    const latestEvents = sortRows(await a.latestPerItem(fo, { by: "time" }));
    await a.fo.rebuild();
    const latestTable = sortRows(await a.latestPerItem(fo, { by: "time" }));
    assert.deepEqual(latestTable, latestEvents, `latestPerItem ${JSON.stringify(f)}`);
  }
  console.log("ok   reads match the events");

  // Reads while a save closes / reopens a check-out: each read sees it either open (time until now) or closed
  // (its stored duration), never with its time lost or counted twice.
  await a.append("items", [item("TF-I9")]);
  await a.append("events", [ev("TF-I9", "check_out", at(5, 10))]);
  const ret = ev("TF-I9", "receive", at(6, 10));
  const day = { since: `${DAY}1T00:00:00+05:30`, until: `${DAY}9T00:00:00+05:30`, itemIds: ["TF-I9"] };
  const open = Date.parse(now) - Date.parse(at(5, 10));
  const closed = Date.parse(at(6, 10)) - Date.parse(at(5, 10));
  const seen = new Set<number>();
  for (let k = 0; k < 40; k++) {
    const save = k % 2 ? a.deleteRow("events", ret.event_id) : a.append("events", [ret]);
    const reads = Array.from({ length: 6 }, () => b.foUse(day, now));
    const [, ...got] = await Promise.all([save, ...reads]);
    for (const r of got) {
      const ms = r[0]?.ms;
      assert.ok(ms === open || ms === closed, `read during a save gave ${ms} ms (want ${open} or ${closed})`);
      seen.add(ms);
    }
  }
  console.log(`ok   reads during saves (saw ${seen.size} states)`);

  await a.deleteItemAndHistory("TF-I3");
  await same("item and history deleted");
} finally {
  await cleanup();
  if (!(await a.fo.ready())) await a.fo.rebuild();
  await same("cleaned up");
  await pool.end();
}
console.log("test-fo-checkouts: all passed");
