// Per-item summaries (src/lib/store/item-summaries.ts, rig-board.ts) against a real Postgres (DATABASE_URL);
// skipped without one. After every kind of save (new, back-dated, edited and deleted events and QC results, item
// type changes, saves running at the same time, a rebuild running alongside saves) the summaries must give the
// same answers as reading the events directly, and the leaderboard the same as the in-memory rules.
// Test rows use ids starting with TS- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import type { Row } from "../src/lib/schema";
import { summariesMatchEvents } from "./kept-table-checks.js";

if (!process.env.DATABASE_URL) {
  console.log("test-item-summaries: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // two "server processes" sharing the database
const b = new PostgresBackend(pool);

const at = (day: number, min = 0) => `2020-01-${String(day).padStart(2, "0")}T10:${String(min).padStart(2, "0")}:00+05:30`;
let n = 0;
const ev = (item: string, action: string, status: string, time: string, extra: Partial<Row> = {}): Row => ({
  event_id: `TS-E${++n}`, batch_id: `TS-B${n}`, item_id: item, action, from_person: "", to_person: "", hub: "TS-HUB",
  status_after: status, occurred_at: time, recorded_at: time, recorded_by: "ts@example.com", note: "", from_id: "",
  to_id: "", from_hub: "", ...extra,
});
const out = (item: string, fo: string, time: string, status = "with_fo") => ev(item, "check_out", status, time, { to_id: fo });
const back = (item: string, fo: string, time: string) => ev(item, "receive", "in_stock", time, { from_id: fo, to_id: "TS-IM" });
const qc = (item: string, status: string, time: string): Row => ({
  check_id: `TS-Q${++n}`, item_id: item, recorded_at: time, recorded_by: "qc@example.com", recorded_by_name: "QC",
  qc_status: status, comment: "",
});
const item = (id: string, type: string): Row => ({ item_id: id, item_type: type, status: "in_stock", current_hub: "TS-HUB" });

const PEOPLE = [["TS-FO1"], ["TS-FO2", "TS-IM"], ["TS-H1"]];

/** Summaries give the same answers as the events, and the leaderboard the same as the in-memory rules. */
async function same(label: string) {
  const rows = await summariesMatchEvents(a, pool, label, "TS-", PEOPLE);
  console.log(`ok   ${label} (${rows} leaderboard rows)`);
}

async function cleanup() {
  await pool.query("delete from qc_checks where check_id like 'TS-%'");
  const items = await pool.query("select item_id from items where item_id like 'TS-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TS-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
  await pool.query("delete from rig_board where item_id like 'TS-%'");
  await pool.query("delete from rig_board_state where item_id like 'TS-%'");
  await pool.query("delete from item_latest where item_id like 'TS-%'");
  await pool.query("delete from item_person_latest where item_id like 'TS-%'");
}

try {
  await cleanup();
  await a.summaries.rebuild({ force: true });
  assert.ok(await a.summaries.ready(), "ready after a rebuild");

  // A rig's life: out to an FO, back, QC pass; out again, back, out again before QC (no result).
  await a.append("items", [item("TS-R1", "rig"), item("TS-R2", "rig"), item("TS-M1", "mobile")]);
  await a.append("events", [out("TS-R1", "TS-FO1", at(1)), out("TS-M1", "TS-FO1", at(1))]);
  await a.append("events", [back("TS-R1", "TS-FO1", at(2))]);
  await a.append("qc_checks", [qc("TS-R1", "pass", at(3))]);
  await same("check-out, check-in, QC pass");
  await a.append("events", [out("TS-R1", "TS-FO2", at(4), "traveling"), back("TS-R1", "TS-FO2", at(5)), out("TS-R1", "TS-FO1", at(6))]);
  await same("several steps in one save");
  await a.append("events", [ev("TS-R1", "check_out", "with_hardware", at(7), { to_id: "TS-H1" })]);
  await a.append("events", [ev("TS-R1", "receive", "with_hardware", at(8), { from_id: "TS-H1" })]);
  await same("hardware moves");

  // Back-dated steps: a QC fail and a check-in recorded with earlier times.
  await a.append("qc_checks", [qc("TS-R1", "fail", at(5, 30))]);
  await same("back-dated QC result");
  await a.append("events", [back("TS-R2", "TS-FO2", at(2)), out("TS-R2", "TS-FO2", at(1))]);
  await same("back-dated check-out in the same save");
  await a.append("events", [ev("TS-R2", "check_out", "pending_hardware", at(1, 1))]);
  await same("back-dated event between others");

  // Edits and deletes.
  const r1 = await a.queryEvents({ itemIds: ["TS-R1"] });
  await a.upsert("events", [{ ...r1[r1.length - 1], note: "edited note" }]);
  await same("note-only edit refreshes the kept copy");
  await a.upsert("events", [{ ...r1[1], occurred_at: at(9) }]);
  await same("edit that moves an event later");
  await a.upsert("events", [{ ...r1[0], item_id: "TS-R2" }, out("TS-R2", "TS-FO1", at(20))]);
  await same("edit that moves an event to another item, plus a new event");
  await a.deleteRow("events", r1[2].event_id);
  await same("event deleted");

  // Edits worked out step by step (not by re-reading the items' histories): a handover given to another FO,
  // where the old FO also used one item before (its row goes back to that) and never the other (its row goes).
  await a.append("items", [item("TS-G1", "rig"), item("TS-G2", "mobile")]);
  await a.append("events", [out("TS-G1", "TS-FO1", at(1)), back("TS-G1", "TS-FO1", at(2))]);
  const hand = [out("TS-G1", "TS-FO1", at(3)), out("TS-G2", "TS-FO1", at(3))];
  await a.append("events", hand);
  await a.upsert("events", hand.map((e) => ({ ...e, to_id: "TS-FO2", to_person: "FO 2" })));
  await same("handover given to another FO");
  // Back again, then the newest event moved before older ones, and one with the same person on both sides.
  await a.upsert("events", hand.map((e) => ({ ...e, to_id: "TS-FO1" })));
  await same("handover given back to the first FO");
  await a.upsert("events", [{ ...hand[0], occurred_at: at(1, 30) }, { ...hand[1], from_id: "TS-FO1" }]);
  await same("newest event back-dated; same person on both sides");
  // Hardware status kept row edited away from hardware; two edits of one item in one save; a move to another item.
  const hw = ev("TS-G1", "receive", "with_hardware", at(4), { from_id: "TS-H1" });
  await a.append("events", [hw, ev("TS-G1", "check_out", "pending_hardware", at(3, 30), { to_id: "TS-H1" })]);
  await same("hardware rows");
  await a.upsert("events", [{ ...hw, status_after: "in_stock" }, { ...hand[0], occurred_at: at(5), to_id: "TS-H1" }]);
  await same("hardware kept row edited away; two edits of one item");
  await a.upsert("events", [{ ...hw, item_id: "TS-G2", from_id: "TS-FO2" }]);
  await same("kept event moved to another item");
  // FO edits racing small check-outs of the same items from another process.
  const racing: Promise<unknown>[] = [];
  for (let k = 0; k < 6; k++) {
    const fo = `TS-FO${k % 2 + 1}`;
    racing.push(a.upsert("events", hand.map((e) => ({ ...e, to_id: fo }))));
    racing.push(b.append("events", [out(k % 2 ? "TS-G1" : "TS-G2", fo, at(3, 10 + k))]));
  }
  await Promise.all(racing);
  // The last write to each item is an FO edit, so a missed step would show (see the memory on race tests).
  await a.upsert("events", hand.map((e) => ({ ...e, to_id: "TS-FO2" })));
  await same("FO edits racing check-outs of the same items");
  const q = (await pool.query("select check_id from qc_checks where check_id like 'TS-%' order by _seq")).rows;
  await a.upsert("qc_checks", [{ ...qc("TS-R1", "fail", at(3)), check_id: q[0].check_id }]);
  await same("QC result edited");
  await a.deleteRow("qc_checks", q[1].check_id);
  await same("QC result deleted");

  // Type changes: a mobile becomes a rig, a rig stops being one; an item added after its events.
  await a.upsert("items", [item("TS-M1", "rig"), item("TS-R2", "power_bank")]);
  await same("item types changed");
  await a.append("events", [out("TS-R3", "TS-FO2", at(10)), back("TS-R3", "TS-FO2", at(11))]);
  await a.append("items", [item("TS-R3", "rig")]);
  await same("rig added after its events");
  await a.deleteItemAndHistory("TS-R3");
  await same("rig deleted with its history");

  // Saves on the same rigs from two processes at once (in and out of time order).
  await a.append("items", [item("TS-C1", "rig"), item("TS-C2", "rig")]);
  const saves: Promise<unknown>[] = [];
  for (let k = 0; k < 30; k++) {
    const db = k % 2 ? a : b;
    const rig = k % 3 ? "TS-C1" : "TS-C2";
    const fo = `TS-FO${k % 2 + 1}`;
    const day = 10 + (k % 7);
    saves.push(db.append("events", [out(rig, fo, at(day, k)), back(rig, fo, at(day, k + 1)), out("TS-C2", fo, at(day, k + 2))]));
    if (k % 4 === 0) saves.push(db.append("qc_checks", [qc(rig, k % 8 ? "pass" : "fail", at(day, k + 1))]));
  }
  await Promise.all(saves);
  await same("concurrent saves on the same rigs");

  // QC results moved, edited and deleted from two processes at once: overlapping moves of one result
  // (A→B and A→C), a move racing a delete, and mixed new + edited results on opposite rigs.
  await a.append("items", [item("TS-QA", "rig"), item("TS-QB", "rig"), item("TS-QC", "rig")]);
  await a.append("events", [
    out("TS-QA", "TS-FO1", at(21)), back("TS-QA", "TS-FO1", at(21, 5)),
    out("TS-QB", "TS-FO2", at(21)), back("TS-QB", "TS-FO2", at(21, 5)),
    out("TS-QC", "TS-FO1", at(21)), back("TS-QC", "TS-FO1", at(21, 5)),
  ]);
  for (let round = 0; round < 5; round++) {
    const q1 = qc("TS-QA", "pass", at(21, 10 + round));
    const q2 = qc("TS-QA", "fail", at(21, 20 + round));
    const qa = qc("TS-QA", "pass", at(21, 30 + round));
    const qb = qc("TS-QB", "pass", at(21, 30 + round));
    await a.append("qc_checks", [q1, q2, qa, qb]);
    const results = await Promise.allSettled([
      a.upsert("qc_checks", [{ ...q1, item_id: "TS-QB" }]),
      b.upsert("qc_checks", [{ ...q1, item_id: "TS-QC" }]),
      a.upsert("qc_checks", [{ ...q2, item_id: "TS-QB" }]),
      b.deleteRow("qc_checks", String(q2.check_id)),
      // Each batch adds a result on one rig and edits one on the other, in opposite order.
      a.upsert("qc_checks", [qc("TS-QA", "fail", at(21, 40 + round)), { ...qb, qc_status: "fail" }]),
      b.upsert("qc_checks", [qc("TS-QB", "fail", at(21, 40 + round)), { ...qa, qc_status: "fail" }]),
    ]);
    const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(failed.length, 0, `QC saves failed: ${failed.map((f) => String(f.reason)).join("; ")}`);
    await same(`concurrent QC moves, deletes and mixed saves (round ${round + 1})`);
  }

  // A rebuild while saves keep coming.
  const rebuild = b.summaries.rebuild({ force: true });
  const during: Promise<unknown>[] = [];
  for (let k = 0; k < 10; k++) {
    during.push(a.append("events", [out("TS-C1", "TS-FO1", at(20, k)), back("TS-C1", "TS-FO1", at(20, k + 1))]));
    during.push(a.append("qc_checks", [qc("TS-C1", "pass", at(20, k + 2))]));
  }
  await Promise.all([rebuild, ...during]);
  assert.ok(await a.summaries.ready(), "ready after a rebuild during saves");
  await same("rebuild during saves");

  // Not ready (events copied behind the app's back): reads go to the events, then a rebuild makes it ready again.
  const { ItemSummaries } = await import("../src/lib/store/item-summaries");
  await ItemSummaries.markStale(pool);
  assert.equal(await a.summaries.usable(), false, "stale summaries are not used");
  await a.summaries.rebuild();
  assert.ok(await a.summaries.ready(), "ready after the automatic rebuild");
  await same("after the automatic rebuild");
} finally {
  await cleanup();
  await pool.end();
}
console.log("test-item-summaries: all passed");
