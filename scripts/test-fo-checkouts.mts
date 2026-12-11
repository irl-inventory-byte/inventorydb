// FO check-out rows (src/lib/store/fo-checkouts.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that every kind of save keeps fo_checkouts equal to the FO check-outs worked out from the events
// (including concurrent saves of one item and saves during a rebuild), and that field usage and each item's
// latest FO check-out read from the table give the same answers as from the events.
// Test rows use ids starting with TF- and are removed at the end.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import type { PoolClient } from "pg";
import { FoCheckouts, READ_LOCK, foTypesSync, type FoReadable } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";
import { foMatchesEvents } from "./kept-table-checks.js";
import { holdsAdvisoryKey } from "./advisory-key";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import { setSpansCheckAlertPoster, spansCheckAlertText, spansStreakAnnounced } from "../src/lib/spans-check-alert";

// The spans check's Slack text (no database needed): only the second check of a streak, never a clean one.
{
  const st = { at: "", checked: 50, fixed: 12, fixedItems: Array.from({ length: 10 }, (_, i) => `I${i}`), error: "", fixingRuns: 2, failedRuns: 0, alertOwedSince: "", alertLastError: "", alertLastTriedAt: "", announced: false };
  const text = spansCheckAlertText(st, "https://app.example");
  assert.ok(text && /I0, I1,[^\n]*I9, \.\.\. \(12 items in all\)/.test(text) && text.includes("https://app.example/admin/database-move"), String(text));
  assert.equal(spansCheckAlertText({ ...st, fixingRuns: 1 }), null, "first fixing check: no alert");
  assert.equal(spansCheckAlertText({ ...st, fixingRuns: 3 }), null, "third fixing check: same streak, no alert");
  assert.equal(spansCheckAlertText({ ...st, fixed: 0, fixedItems: [], fixingRuns: 0 }), null, "clean check: no alert");
  // A failure keeps fixingRuns at 2 but only alerts about failing (once it is the second failure).
  assert.equal(spansCheckAlertText({ ...st, error: "boom", failedRuns: 1 }), null, "first failure: no alert");
  assert.match(spansCheckAlertText({ ...st, error: "boom", failedRuns: 2 }) ?? "", /failed 2 times in a row[\s\S]*boom/);
  // A clean check after an announced streak says so once; without an announced streak it stays quiet.
  const clean = { ...st, fixed: 0, fixedItems: [], fixingRuns: 0 };
  assert.match(spansCheckAlertText(clean, "", true) ?? "", /back to normal[\s\S]*all 50 items matched again/);
  assert.equal(spansCheckAlertText({ ...st, fixingRuns: 3 }, "", true), null, "still fixing: no recovery message");
  assert.equal(spansCheckAlertText({ ...st, error: "boom", failedRuns: 3 }, "", true), null, "still failing: no recovery message");
  assert.equal(spansStreakAnnounced(clean, true), false, "a clean check ends the announced streak");
  assert.equal(spansStreakAnnounced({ ...st, fixingRuns: 1 }, false), false, "one fixing check announces nothing");
  assert.equal(spansStreakAnnounced(st, false), true, "the second fixing check announces the streak");
  assert.equal(spansStreakAnnounced({ ...st, error: "boom", failedRuns: 1 }, true), true, "a failure keeps it announced");
  console.log("ok   spans check Slack alert text");
}

if (!process.env.DATABASE_URL) {
  console.log("test-fo-checkouts: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // two "server processes" sharing the database
const b = new PostgresBackend(pool);
// A few events per rebuild piece, so the rebuilds below run in many pieces (they are sized by time otherwise).
a.fo.pieceSize = b.fo.pieceSize = 4;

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
  await foMatchesEvents(pool, label, "TF-");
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
  {
    // A note-only edit of a whole past handover recomputes nothing: no field usage or totals row is written
    // (a row's xmin changes with every update, even one to the same values). An edit of a counted column
    // still writes both.
    const touched = `select (select coalesce(string_agg(xmin::text || event_id, ',' order by event_id), '') from fo_checkouts where item_id like 'TF-%')
      || '|' || (select coalesce(string_agg(xmin::text, ',' order by day, item_id, to_id), '') from fo_use_days where item_id like 'TF-%')
      || '|' || (select coalesce(string_agg(t.xmin::text, ',' order by t.xmin::text), '') from (
           select xmin from event_totals union all select xmin from event_totals_hubs union all select xmin from event_totals_all
           union all select xmin from event_totals_hubs_all union all select xmin from event_totals_days_from
           union all select xmin from event_totals_days_to) t) as s`;
    const rows = (await pool.query("select * from events where item_id like 'TF-%'")).rows as Record<string, unknown>[];
    const text = (r: Record<string, unknown>): Row =>
      Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
    const was = (await pool.query(touched)).rows[0].s;
    await a.upsert("events", rows.map((r) => ({ ...text(r), note: "note edited" })));
    assert.equal((await pool.query(touched)).rows[0].s, was, "a note-only edit wrote field usage or totals rows");
    await same("note-only edit of every event");
    await a.upsert("events", rows.map((r) => ({ ...text(r), note: "note edited", hub: "TF-HUB9" })));
    assert.notEqual((await pool.query(touched)).rows[0].s, was, "a hub edit left field usage and totals alone");
    await same("hub edit of every event");
  }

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
  await same("items added after their check-outs were stored");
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

  // FOs using an item again months apart, and a check-out moved by more than a year (both its old and new
  // days, and the year after each, change).
  await a.append("items", [item("TF-I10")]);
  const far = ev("TF-I10", "check_out", "2025-12-01T09:00:00+05:30");
  await a.append("events", [
    far, ev("TF-I10", "receive", "2025-12-02T09:00:00+05:30"),
    ev("TF-I10", "check_out", "2026-02-01T09:00:00+05:30", { to_id: "TF-P2" }), ev("TF-I10", "receive", "2026-02-03T09:00:00+05:30"),
    ev("TF-I10", "check_out", "2026-03-01T09:00:00+05:30"), ev("TF-I10", "receive", "2026-03-05T09:00:00+05:30"),
    ev("TF-I10", "check_out", "2026-11-15T09:00:00+05:30"), ev("TF-I10", "receive", "2026-11-16T09:00:00+05:30"),
  ]);
  await same("FOs using an item again months apart");
  await a.upsert("events", [{ ...far, occurred_at: "2027-01-10T09:00:00+05:30" }]);
  await same("a check-out moved by more than a year");
  await a.upsert("events", [{ ...far, occurred_at: "2025-11-20T09:00:00+05:30" }]);
  await same("and back");

  // Item types and whole days over up to a year: the spans give the same answers as the day rows.
  assert.ok(await a.fo.spansReady(), "spans ready");
  const spanFilters = [
    ["2026-11-11", "2026-11-19"], ["2026-11-12", "2026-11-13"], ["2026-11-01", "2026-12-01"],
    ["2026-01-01", "2026-12-31"], ["2025-11-18", "2026-11-19"], ["2026-11-14", "2026-11-17"], ["2026-11-17", "2027-01-05"],
    ["2025-11-20", "2026-11-21"], ["2026-02-01", "2026-03-02"], ["2026-02-02", "2026-11-16"], ["2025-12-01", "2026-03-01"],
  ].map(([f, t]) => ({ since: `${f}T00:00:00+05:30`, until: `${t}T00:00:00+05:30`, itemTypes: ["sd_card", "rig", "mobile"] }));
  const daysOnly = Object.assign(Object.create(Object.getPrototypeOf(a.fo)), a.fo, {
    read: <T,>(fn: (r: FoReadable, db: PoolClient) => Promise<T | null>) => a.fo.read((r, db) => fn({ ...r, spans: false }, db)),
  });
  const viaDays = Object.assign(Object.create(Object.getPrototypeOf(a)), a, { fo: daysOnly }) as PostgresBackend;
  for (const f of spanFilters) {
    const fromSpans = sortRows((await a.foUse(f, now)).filter((r) => r.item_id.startsWith("TF-")));
    const fromDays = sortRows((await viaDays.foUse(f, now)).filter((r) => r.item_id.startsWith("TF-")));
    assert.deepEqual(fromSpans, fromDays, `foUse from spans ${JSON.stringify(f)}`);
  }
  console.log("ok   span reads match the day rows");

  // Field usage while a rebuild fills the side copies and swaps them in: the same numbers before, during and
  // after, and never from the raw events while the live tables still match them (a layout change only).
  {
    const wholeDays = filters.filter((f) => !f.since || f.since.endsWith("T00:00:00+05:30")).filter((f) => !("itemIds" in f));
    const read = async () => Promise.all(wholeDays.map(async (f) => sortRows((await b.foUse(f, now)).filter((r) => r.item_id.startsWith("TF-")))));
    const want = await read();
    const indexNames = async () =>
      (await pool.query("select tablename, indexname from pg_indexes where tablename in ('fo_checkouts', 'fo_use_days') order by 1, 2")).rows;
    const namesBefore = await indexNames();
    let used = new Set<string>();
    b.fo.onRead = (src) => void used.add(src);
    const during = async (label: string, allowRaw: boolean) => {
      used = new Set<string>();
      a.fo.afterPiece = async () => {
        assert.deepEqual(await read(), want, `${label}: field usage mid-rebuild`);
        if (!allowRaw) assert.ok(!used.has("raw"), `${label}: read the raw events mid-rebuild`);
      };
      try {
        await a.fo.rebuild({ force: true });
      } finally {
        a.fo.afterPiece = null;
      }
      assert.ok(await a.fo.ready(), `${label}: ready after the rebuild`);
      assert.deepEqual(await read(), want, `${label}: field usage after the swap`);
      assert.deepEqual(await indexNames(), namesBefore, `${label}: index names kept`);
      return used;
    };
    /** The replacing step waits for the paused read (on the read lock, see FoCheckouts.read). */
    const someoneWaits = async (what: string) => {
      for (let k = 0; ; k++) {
        const w = await pool.query(
          `select count(*)::int as n from pg_locks where ${holdsAdvisoryKey("$1::bigint")} and not granted`,
          [READ_LOCK],
        );
        if (w.rows[0].n > 0) return;
        assert.ok(k < 400, `${what} never waited for the paused read`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    /**
     * A read of the side copies paused between choosing them and its query while `replace` runs: `replace`
     * must wait for it, and the read must neither fail nor see the tables replaced.
     */
    const pausedRead = async (label: string, replace: () => Promise<void>) => {
      const covering = wholeDays.find((f) => f.since)!;
      const wantOne = want[wholeDays.indexOf(covering)];
      let resume!: () => void;
      let chose!: () => void;
      const chosen = new Promise<void>((r) => (chose = r));
      b.fo.afterChoose = async () => {
        b.fo.afterChoose = null;
        chose();
        await new Promise<void>((r) => (resume = r));
      };
      used = new Set<string>();
      const reading = b.foUse(covering, now);
      await chosen;
      const replacing = replace();
      try {
        await someoneWaits(label);
      } finally {
        resume();
      }
      const got = sortRows((await reading).filter((r) => r.item_id.startsWith("TF-")));
      assert.deepEqual(got, wantOne, `${label}: the paused read`);
      assert.deepEqual([...used], ["next"], `${label}: the paused read used the side copies`);
      await replacing;
    };
    try {
      // A deploy that changed fo_use_days' layout: its rows lack item types and open check-outs until rebuilt.
      await pool.query("update fo_checkouts_state set days_v2 = false");
      await pool.query("update fo_use_days set item_type = '', open_n = 0, open_s = 0 where item_id like 'TF-%'");
      const v1 = await during("layout change", false);
      assert.ok(v1.has("v1") && v1.has("next"), `layout change: read the old layout, then the side copies (${[...v1]})`);
      // Events changed outside the app: raw only until the side copies cover the range.
      await FoCheckouts.markStale(pool);
      const stale = await during("stale tables", true);
      assert.ok(stale.has("next"), `stale tables: read the side copies once they covered the range (${[...stale]})`);
      // A forced rebuild of ready tables: the live tables keep answering.
      const forced = await during("forced rebuild", false);
      assert.ok([...forced].every((s) => s === "live" || s === "checkouts"), `forced rebuild reads the live tables (${[...forced]})`);

      // Races: the swap, and a new rebuild starting fresh side copies after one was cut short, while a read
      // that chose the side copies has not run its query yet.
      await FoCheckouts.markStale(pool);
      let rebuilding: Promise<void> | null = null;
      await new Promise<void>((started, failed) => {
        a.fo.afterPiece = async (done, total) => {
          if (done < total) return;
          a.fo.afterPiece = null;
          // Every piece built; the swap comes once this returns.
          void pausedRead("swap", () => rebuilding!).then(started, failed);
        };
        rebuilding = a.fo.rebuild({ force: true });
        rebuilding.catch(failed);
      });
      assert.ok(await a.fo.ready(), "ready after the paused swap");
      await FoCheckouts.markStale(pool);
      // A rebuild cut short after its last piece (like a restart): its side copies stay, covering every day.
      a.fo.afterPiece = async (done, total) => {
        if (done === total) throw new Error("cut short");
      };
      await assert.rejects(a.fo.rebuild({ force: true }), /cut short/);
      a.fo.afterPiece = null;
      await pausedRead("fresh side copies", () => a.fo.rebuild({ force: true }));
      assert.ok(await a.fo.ready(), "ready after the restarted rebuild");
      assert.deepEqual(await read(), want, "field usage after the restarted rebuild");
      console.log("ok   reads paused across a swap / a restarted rebuild");
    } finally {
      b.fo.onRead = null;
      b.fo.afterChoose = null;
      a.fo.afterPiece = null;
    }
    const left = await pool.query("select to_regclass('fo_use_days_next') as d, to_regclass('fo_checkouts_next') as c, next_gen from fo_checkouts_state");
    assert.deepEqual(left.rows[0], { d: null, c: null, next_gen: 0 }, "side copies gone after the swap");
  }
  // The swapped-in day rows got their prev_d and spans back (same() compares them with a fresh fill).
  assert.ok(await a.fo.spansReady(), "spans filled again after the swaps");
  await same("after rebuilds with side copies");
  console.log("ok   field usage during rebuilds");

  // An item's type changes / its items row is deleted: field usage by type follows.
  await a.upsert("items", [item("TF-I4", "rig")]);
  await same("item type changed");
  const rigs = { since: `${DAY}1T00:00:00+05:30`, until: `${DAY}9T00:00:00+05:30`, itemTypes: ["rig"] };
  const rigRows = (await a.foUse(rigs, now)).filter((r) => r.item_id.startsWith("TF-")).map((r) => r.item_id);
  assert.ok(rigRows.includes("TF-I4"), "a retyped item is read under its new type");
  await a.deleteRow("items", "TF-I4");
  await same("items row deleted");
  // Type changes at the same time as saves of the same item: the rows end up with the type it ends with.
  await Promise.all(
    Array.from({ length: 12 }, (_, k) =>
      k % 2
        ? (k % 4 === 1 ? a : b).upsert("items", [item("TF-I5", ["rig", "mobile", "sd_card"][k % 3])])
        : (k % 4 === 0 ? b : a).append("events", [ev("TF-I5", "check_out", at(8, 12 + k))]),
    ),
  );
  await same("type changes during saves of the same item");

  // A writer that read the old type before another writer changed it (so saw "no change") still leaves the
  // rows with the type it writes. Writer A changes TF-I5 to mobile in an open transaction; writer B writes
  // it as rig (its type before A), blocks on A's row, and runs on once A commits.
  await a.upsert("items", [item("TF-I5", "rig")]);
  await same("TF-I5 is a rig");
  const writerA = await pool.connect();
  try {
    await writerA.query("begin");
    await writerA.query("update items set item_type = 'mobile' where item_id = 'TF-I5'");
    await foTypesSync(writerA, ["TF-I5"]);
    const writerB = b.upsert("items", [item("TF-I5", "rig")]);
    // Wait until B is blocked on A (it has read the old type by then).
    for (let k = 0; ; k++) {
      const w = await pool.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()");
      if (w.rows[0].n > 0) break;
      assert.ok(k < 200, "writer B never waited for writer A");
      await new Promise((r) => setTimeout(r, 25));
    }
    await writerA.query("commit");
    await writerB;
  } finally {
    writerA.release();
  }
  const t5 = await pool.query("select distinct item_type from fo_use_days where item_id = 'TF-I5' and uses <> 0");
  assert.deepEqual(t5.rows.map((r) => r.item_type), ["rig"], "rows follow the last writer's type");
  await same("unchanged-type writer after a type change");
  const after = (await a.foUse(rigs, now)).filter((r) => r.item_id.startsWith("TF-")).map((r) => r.item_id);
  assert.ok(!after.includes("TF-I4"), "check-outs of an item without an items row are not read by type");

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
    const reads = Array.from({ length: 6 }, (_, j) =>
      j % 2 ? b.foUse(day, now) : b.foUse({ since: day.since, until: day.until, itemTypes: ["sd_card"] }, now),
    );
    const [, ...got] = await Promise.all([save, ...reads]);
    for (const r of got) {
      const ms = r.find((x) => x.item_id === "TF-I9")?.ms;
      assert.ok(ms === open || ms === closed, `read during a save gave ${ms} ms (want ${open} or ${closed})`);
      seen.add(ms);
    }
  }
  console.log(`ok   reads during saves (saw ${seen.size} states)`);

  await a.deleteItemAndHistory("TF-I3");
  await same("item and history deleted");

  {
    // Spans are kept by differences (fo-spans.ts refreshSpans): random saves over ~1.5 years (across 128-day
    // span blocks and the 366-day gap limit) of a few items and FOs, where FOs start and stop using an item on
    // a day, must leave prev_d and the spans equal to a fresh rebuild (same() compares them) after each step.
    let seed = 7;
    const rnd = (k: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % k;
    };
    const base = Date.parse("2025-06-01T00:00:00Z");
    const time = (day: number, h: number) => `${new Date(base + day * 86_400_000).toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:00:00+05:30`;
    const items = ["TF-R1", "TF-R2", "TF-R3"];
    await a.append("items", items.map((id) => item(id)));
    const fo = (): Row => (rnd(4) === 0 ? { to_id: "", to_person: `Ravi ${rnd(2)}` } : { to_id: `TF-P${rnd(3)}` });
    // Days clustered so FOs return to an item within and beyond 366 days.
    const someDay = () => [rnd(30), 120 + rnd(20), 250 + rnd(10), 380 + rnd(140), rnd(520)][rnd(5)];
    const stored: Row[] = [];
    for (let step = 0; step < 24; step++) {
      const kind = step < 4 ? 0 : rnd(5);
      if (kind <= 1) {
        // A handover of several check-outs (and some returns) on random days.
        const batch = Array.from({ length: 4 + rnd(10) }, () =>
          ev(items[rnd(3)], rnd(4) ? "check_out" : "receive", time(someDay(), rnd(24)), fo()),
        );
        await a.append("events", batch);
        stored.push(...batch);
      } else if (kind === 2) {
        // Some moved to another day, FO or item.
        const edits = Array.from({ length: 1 + rnd(4) }, () => stored[rnd(stored.length)]);
        const out = [...new Map(edits.map((e) => [e.event_id, e])).values()].map((e): Row => {
          const r = rnd(3);
          const next: Row = r === 0 ? { ...e, occurred_at: time(someDay(), rnd(24)) } : r === 1 ? { ...e, ...fo() } : { ...e, item_id: items[rnd(3)] };
          stored[stored.findIndex((s) => s.event_id === e.event_id)] = next;
          return next;
        });
        await a.upsert("events", out);
      } else if (kind === 3) {
        const i = rnd(stored.length);
        await a.deleteRow("events", stored[i].event_id);
        stored.splice(i, 1);
      } else {
        // A check-out of every item on one day, by one FO.
        const day = someDay();
        const who = fo();
        const batch = items.map((id, k) => ev(id, "check_out", time(day, k), who));
        await a.append("events", batch);
        stored.push(...batch);
      }
      await foMatchesEvents(pool, `random saves, step ${step}`, "TF-");
    }
    const got = await pool.query("select count(*)::int as n, count(distinct start)::int as s from fo_use_spans where item_id like 'TF-R%' and lvl = 7");
    assert.ok(got.rows[0].s >= 3, `the random saves cover several 128-day blocks: ${JSON.stringify(got.rows[0])}`);
    const gaps = await pool.query("select count(*)::int as n from fo_use_spans where item_id like 'TF-R%' and cardinality(gaps) > 0");
    assert.ok(gaps.rows[0].n > 0, "the random saves leave spans with gaps");
    console.log("ok   random saves keep the spans equal to a fresh rebuild");

    // The daily check (FoCheckouts.checkSpans) finds spans / prev_d spoiled behind the app's back and rewrites
    // only those items. Spoil: a wrong sum (TF-R1), a missing span (TF-R2), a stray span and a wrong prev_d
    // (TF-R3); TF-I1's spans only differ in the float's last bits, which counts as equal.
    const spans = async () =>
      (await pool.query("select concat_ws('|', item_id, lvl, start, uses, secs, pairs, gaps::text) as v from fo_use_spans where item_id like 'TF-%' order by 1")).rows.map((r) => r.v);
    const good = await spans();
    await pool.query("update fo_use_spans set uses = uses + 3, secs = secs + 60 where item_id = 'TF-R1' and lvl = 4");
    const gone = await pool.query("delete from fo_use_spans where ctid = (select ctid from fo_use_spans where item_id = 'TF-R2' and lvl = 7 limit 1)");
    assert.equal(gone.rowCount, 1, "a TF-R2 span to delete");
    await pool.query("insert into fo_use_spans (item_id, lvl, start, item_type, uses, secs, open_n, open_s, pairs, gaps) values ('TF-R3', 0, 3, 'sd_card', 1, 5, 0, 0, 1, '{}')");
    const pv = await pool.query("update fo_use_days set prev_d = coalesce(prev_d, 0) + 1 where ctid = (select ctid from fo_use_days where item_id = 'TF-R3' and uses <> 0 limit 1)");
    assert.equal(pv.rowCount, 1, "a TF-R3 day row to spoil");
    await pool.query("update fo_use_spans set secs = secs * (1 + 1e-12) where item_id = 'TF-I1' and secs > 0");
    await assert.rejects(foMatchesEvents(pool, "spoiled", "TF-"), /differ from a fresh rebuild/, "the spoiled spans are caught by the comparison");
    // Not while a rebuild (another process) holds the field usage rebuild lock.
    const other = await pool.connect();
    try {
      await other.query(`select pg_advisory_lock(${REBUILD_LOCKS.foCheckouts})`);
      assert.equal(await a.fo.checkSpans(), null, "no check while a rebuild runs");
    } finally {
      await other.query(`select pg_advisory_unlock(${REBUILD_LOCKS.foCheckouts})`);
      other.release();
    }
    // Slack alerts of the checks below are captured here (one per streak of two checks in a row).
    const alerts: string[] = [];
    // (Declared before any assert narrows `alerts`.)
    const capture = (text: string) => {
      alerts.push(text);
    };
    setSpansCheckAlertPoster(async (text) => capture(text));
    // Posts run in the background: wait for the process's delivery of an owed alert, then a moment more.
    const settle = async (fo: FoCheckouts = a.fo) => {
      await fo.spansAlertRun;
      await new Promise((r) => setTimeout(r, 20));
    };
    // Due once a day: started by a read (as pages do) when a day has passed; a few items per piece.
    a.fo.spansCheckSize = 2;
    let pieces = 0;
    a.fo.atStep = async (step) => {
      if (step === "spans check piece") pieces++;
    };
    const run = a.fo.startDueSpansCheck(Date.now() + 2 * 86_400_000);
    assert.ok(run, "the check is due after a day");
    assert.equal(a.fo.startDueSpansCheck(Date.now() + 2 * 86_400_000), null, "one check at a time");
    const res = await run;
    assert.ok(res, "the check ran");
    assert.deepEqual([...res.fixed].sort(), ["TF-R1", "TF-R2", "TF-R3"], "only the spoiled items are rewritten");
    assert.ok(res.checked >= 4 && pieces >= 2, `checked in pieces: ${res.checked} items, ${pieces} pieces`);
    await foMatchesEvents(pool, "spans repaired", "TF-");
    const back = await spans();
    assert.equal(back.length, good.length, "as many spans as before the spoiling");
    const st1 = (await a.fo.status()).spansCheck;
    assert.ok(st1 && st1.fixed === 3 && st1.checked === res.checked && st1.fixingRuns === 1 && !st1.error, `status shows the fixes: ${JSON.stringify(st1)}`);
    assert.deepEqual([...st1.fixedItems].sort(), ["TF-R1", "TF-R2", "TF-R3"], "status names the fixed items");
    const again = await a.fo.checkSpans();
    assert.deepEqual(again?.fixed, [], "nothing left to fix");
    const st2 = (await a.fo.status()).spansCheck;
    assert.ok(st2 && st2.fixed === 0 && st2.fixingRuns === 0 && st2.failedRuns === 0, `status after a clean check: ${JSON.stringify(st2)}`);
    assert.equal(st2.alertOwedSince, "", "no alert owed");
    await settle();
    assert.deepEqual(alerts, [], "no Slack alert for one fixing check or a clean one");
    // A failing check is kept in the status (and counted), and leaves the run of fixing checks as it was.
    a.fo.atStep = async (step) => {
      if (step === "spans check piece") throw new Error("test failure in the spans check");
    };
    await assert.rejects(a.fo.checkSpans(), /test failure/);
    await settle();
    assert.equal(alerts.length, 0, "no Slack alert for the first failure");
    await assert.rejects(a.fo.checkSpans(), /test failure/);
    const st3 = (await a.fo.status()).spansCheck;
    assert.ok(st3 && /test failure/.test(st3.error) && st3.failedRuns === 2 && st3.fixingRuns === 0, `status after failures: ${JSON.stringify(st3)}`);
    await settle();
    assert.equal(alerts.length, 1, "one Slack alert when two checks in a row fail");
    assert.match(alerts[0], /failed 2 times in a row[\s\S]*test failure in the spans check/, "the alert names the error");
    await assert.rejects(a.fo.checkSpans(), /test failure/);
    await settle();
    assert.equal(alerts.length, 1, "no second alert for a third failure in the same streak");
    // Two checks in a row that fix items are counted (the admin page flags them).
    alerts.length = 0;
    for (let i = 1; i <= 3; i++) {
      a.fo.atStep = null;
      await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
      const r = await a.fo.checkSpans();
      assert.deepEqual(r?.fixed, ["TF-R1"], "the spoiled item is fixed");
      const st = (await a.fo.status()).spansCheck;
      assert.ok(st && st.fixingRuns === i && st.failedRuns === 0 && !st.error, `fixing run ${i}: ${JSON.stringify(st)}`);
      await settle();
      assert.equal(alerts.length, i >= 2 ? 1 : 0, `Slack alerts after fixing run ${i}: ${JSON.stringify(alerts)}`);
    }
    assert.match(alerts[0], /fix items 2 times in a row[\s\S]*TF-R1/, "the alert names the fixed items");
    // A clean check ends the announced streak and says so once; the next clean check stays quiet.
    assert.deepEqual((await a.fo.checkSpans())?.fixed, [], "clean check");
    await settle();
    assert.equal(alerts.length, 2, `one "back to normal" message after the announced streak: ${JSON.stringify(alerts)}`);
    assert.match(alerts[1], /back to normal[\s\S]*items matched again/, "the recovery message");
    assert.equal((await a.fo.status()).spansCheck?.announced, false, "no streak outstanding after the clean check");
    assert.deepEqual((await a.fo.checkSpans())?.fixed, [], "second clean check");
    await settle();
    assert.equal(alerts.length, 2, "no message for a clean check with no announced streak");
    // The next streak of two gets its own alert.
    for (let i = 1; i <= 2; i++) {
      await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
      assert.deepEqual((await a.fo.checkSpans())?.fixed, ["TF-R1"], "fixed again");
    }
    await settle();
    assert.equal(alerts.length, 3, "a new streak alerts again");
    // The record is kept in the database: a fresh process (a restart, or another server) shows the same last
    // check and carries on its runs in a row.
    const fresh = new FoCheckouts(pool);
    const st4 = (await fresh.status()).spansCheck;
    assert.ok(st4 && st4.fixingRuns === 2 && st4.announced && st4.fixed === 1 && st4.fixedItems[0] === "TF-R1", `status after a restart: ${JSON.stringify(st4)}`);
    fresh.spansCheckSize = 2;
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    // Writing the record never waits for saves: a save mid-transaction (items and events row-locked, fo_checkouts_state
    // locked by a rebuild-like hold) does not stop the check from storing its result.
    const saver = await pool.connect();
    try {
      await saver.query("begin");
      await saver.query("select 1 from fo_checkouts_state where id = 1 for update");
      await saver.query("lock table events, items in row exclusive mode");
      const t0 = Date.now();
      // The check itself reads fo_checkouts_state (plain reads never wait), so it runs while the lock is held.
      const r4 = await fresh.checkSpans();
      assert.deepEqual(r4?.fixed, ["TF-R1"], "the spoiled item is fixed after the restart");
      assert.ok(Date.now() - t0 < 30_000, "the check did not wait for the open transaction");
    } finally {
      await saver.query("rollback");
      saver.release();
    }
    const st5 = (await a.fo.status()).spansCheck;
    assert.ok(st5 && st5.fixingRuns === 3, `the other process sees the run continued by the restarted one: ${JSON.stringify(st5)}`);
    await settle(fresh);
    assert.equal(alerts.length, 3, "no new alert for the third fixing check of the streak carried over the restart");
    // The last result and both run counts are kept in the database, so a restart (a fresh backend on the same
    // database) carries a streak on: when its second check runs after a restart it still alerts, once.
    const stBefore = (await a.fo.status()).spansCheck;
    const restarted = () => {
      const fresh = new PostgresBackend(pool);
      fresh.fo.spansCheckSize = 2;
      return fresh;
    };
    let c = restarted();
    assert.deepEqual((await c.fo.status()).spansCheck, stBefore, "status after a restart is the stored one");
    const kept = await pool.query("select fixing_runs from fo_spans_check where id = 1");
    assert.equal(kept.rows[0].fixing_runs, 3, `stored run counts: ${JSON.stringify(kept.rows[0])}`);
    alerts.length = 0;
    assert.deepEqual((await c.fo.checkSpans())?.fixed, [], "clean check after the restart");
    assert.equal((await c.fo.status()).spansCheck?.fixingRuns, 0, "the clean check ended the streak");
    // The announced streak is stored too: the first clean check after the restart says "back to normal", once.
    await settle(c.fo);
    assert.equal(alerts.length, 1, `recovery message after the restart: ${JSON.stringify(alerts)}`);
    assert.match(alerts[0], /back to normal/);
    assert.equal((await a.fo.status()).spansCheck?.announced, false, "the other process sees the streak ended");
    assert.deepEqual((await a.fo.checkSpans())?.fixed, [], "clean again in the other process");
    await settle();
    assert.equal(alerts.length, 1, "no second recovery message from the other process");
    alerts.length = 0;
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], "first fixing check, then a restart");
    await settle(c.fo);
    assert.equal(alerts.length, 0, "no alert for the first fixing check");
    c = restarted();
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], "second fixing check, after the restart");
    const stR = (await c.fo.status()).spansCheck;
    assert.ok(stR && stR.fixingRuns === 2 && stR.failedRuns === 0, `the streak carried across the restart: ${JSON.stringify(stR)}`);
    await settle(c.fo);
    assert.equal(alerts.length, 1, "the second check of a streak alerts after a restart");
    assert.match(alerts[0], /fix items 2 times in a row[\s\S]*TF-R1/);
    c = restarted();
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], "third fixing check, after another restart");
    assert.equal((await c.fo.status()).spansCheck?.fixingRuns, 3);
    await settle(c.fo);
    assert.equal(alerts.length, 1, "no second alert for the same streak after a restart");
    // A failing streak carries across a restart too (and keeps the fixing run count).
    c.fo.atStep = async (step) => {
      if (step === "spans check piece") throw new Error("test failure after restart");
    };
    await assert.rejects(c.fo.checkSpans(), /test failure after restart/);
    c = restarted();
    c.fo.atStep = async (step) => {
      if (step === "spans check piece") throw new Error("test failure after restart");
    };
    await assert.rejects(c.fo.checkSpans(), /test failure after restart/);
    const stF = (await c.fo.status()).spansCheck;
    assert.ok(stF && stF.failedRuns === 2 && stF.fixingRuns === 3 && /after restart/.test(stF.error), `failures across a restart: ${JSON.stringify(stF)}`);
    await settle(c.fo);
    assert.equal(alerts.length, 2, "two failures in a row across a restart alert once");
    assert.match(alerts[1], /failed 2 times in a row[\s\S]*test failure after restart/);
    c.fo.atStep = null;
    assert.deepEqual((await c.fo.checkSpans())?.fixed, [], "clean check ends both streaks");
    assert.deepEqual([(await a.fo.status()).spansCheck?.fixingRuns, (await a.fo.status()).spansCheck?.failedRuns], [0, 0], "other processes see the stored result");
    await settle(c.fo);
    assert.equal(alerts.length, 3, "one recovery message once both announced streaks end");
    assert.match(alerts[2], /back to normal/);
    // A Slack outage never loses a streak's alert: it is stored as owed with the check and retried until Slack
    // takes it (on a later check, or by the first page read after a restart), and still posted once per streak.
    let slackDown = true;
    setSpansCheckAlertPoster(async (text) => {
      if (slackDown) throw new Error("test: Slack is down");
      capture(text);
    });
    const owed = async () => (await pool.query("select alert_text, alert_at, alert_claimed_at from fo_spans_check where id = 1")).rows[0];
    alerts.length = 0;
    for (let i = 1; i <= 2; i++) {
      await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
      assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], `fixing check ${i} while Slack is down`);
      await settle(c.fo);
    }
    assert.equal(alerts.length, 0, "nothing reached Slack while it is down");
    const o1 = await owed();
    assert.ok(/fix items 2 times in a row[\s\S]*TF-R1/.test(o1.alert_text) && o1.alert_at && o1.alert_claimed_at === null, `the alert is kept owed: ${JSON.stringify(o1)}`);
    // The admin page shows the owed alert and since when (the check that made it due), from any process.
    const stOwed = (await c.fo.status()).spansCheck;
    assert.ok(stOwed && stOwed.alertOwedSince === o1.alert_at && stOwed.fixingRuns === 2, `status shows the owed alert: ${JSON.stringify(stOwed)}`);
    // ...and why the last try to post it failed, and when.
    assert.equal(stOwed.alertLastError, "test: Slack is down", "status shows the last Slack error");
    assert.ok(stOwed.alertLastTriedAt >= o1.alert_at && !Number.isNaN(Date.parse(stOwed.alertLastTriedAt)), `status shows when it was tried: ${stOwed.alertLastTriedAt}`);
    assert.equal((await a.fo.status()).spansCheck?.alertLastError, "test: Slack is down", "another process shows the error too");
    assert.equal((await a.fo.status()).spansCheck?.alertOwedSince, o1.alert_at, "another process shows it too");
    // The next check (same streak, Slack still down) keeps the same alert owed and adds none.
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], "third fixing check while Slack is down");
    await settle(c.fo);
    assert.equal(c.fo.startSpansAlertRetry(), null, "between checks a process retries at most every few minutes");
    const o2 = await owed();
    assert.deepEqual([o2.alert_text, o2.alert_at, alerts.length], [o1.alert_text, o1.alert_at, 0], "still the one owed alert");
    assert.equal((await c.fo.status()).spansCheck?.alertOwedSince, o1.alert_at, "a later check keeps showing since when it is owed");
    // Slack is back; a restart (the server restarted after the check): the first page read delivers it, once.
    slackDown = false;
    c = restarted();
    await c.fo.read(async () => null);
    await settle(c.fo);
    assert.equal(alerts.length, 1, `the owed alert is posted after the restart: ${JSON.stringify(alerts)}`);
    assert.equal(alerts[0], o1.alert_text, "the message of the check that made it due");
    assert.equal((await owed()).alert_text, "", "delivered: no longer owed");
    assert.equal((await c.fo.status()).spansCheck?.alertOwedSince, "", "status: no alert owed once delivered");
    const del = (await pool.query("select alert_error, alert_tried_at from fo_spans_check where id = 1")).rows[0];
    assert.deepEqual([del.alert_error, del.alert_tried_at], ["", ""], "delivered: the last Slack error is cleared");
    const stDel = (await c.fo.status()).spansCheck;
    assert.deepEqual([stDel?.alertLastError, stDel?.alertLastTriedAt], ["", ""], "status: no Slack error once delivered");
    const peer = restarted();
    await peer.fo.read(async () => null);
    await settle(peer.fo);
    await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
    assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], "fourth fixing check");
    await settle(c.fo);
    assert.equal(alerts.length, 1, "no second message for the streak (another process, a later check)");
    // A retry on a later check (no restart): Slack down at the second failure, back by the next check.
    alerts.length = 0;
    slackDown = true;
    c.fo.atStep = async (step) => {
      if (step === "spans check piece") throw new Error("test failure while Slack is down");
    };
    for (let i = 0; i < 2; i++) await assert.rejects(c.fo.checkSpans(), /while Slack is down/);
    await settle(c.fo);
    assert.ok(alerts.length === 0 && /failed 2 times in a row/.test((await owed()).alert_text), "the failure alert is owed");
    slackDown = false;
    await assert.rejects(c.fo.checkSpans(), /while Slack is down/);
    await settle(c.fo);
    assert.equal(alerts.length, 1, "the next check (a third failure) delivers the owed alert, once");
    assert.match(alerts[0], /failed 2 times in a row[\s\S]*while Slack is down/);
    c.fo.atStep = null;
    // Two processes retrying together post it once (the first claims it); a claim left by a process that stopped
    // mid-post runs out, so another delivers it later.
    alerts.length = 0;
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => (release = r));
    setSpansCheckAlertPoster(async (text) => {
      await slow;
      capture(text);
    });
    await pool.query("update fo_spans_check set alert_text = 'test owed alert', alert_at = 'T1', alert_claimed_at = null where id = 1");
    const p1 = c.fo.deliverSpansCheckAlert();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "another process leaves a claimed alert alone");
    release();
    assert.equal(await p1, true);
    assert.deepEqual(alerts, ["test owed alert"], "posted once by two processes");
    await pool.query("update fo_spans_check set alert_text = 'test stale claim', alert_at = 'T2', alert_claimed_at = now() - interval '10 minutes' where id = 1");
    assert.equal(await peer.fo.deliverSpansCheckAlert(), true, "a stale claim is taken over");
    assert.deepEqual(alerts, ["test owed alert", "test stale claim"]);
    assert.equal((await owed()).alert_text, "");
    // A failed post gives the claim back at once, so the next try (any process) need not wait for it to run out.
    setSpansCheckAlertPoster(async () => {
      throw new Error("test: Slack is down");
    });
    await pool.query("update fo_spans_check set alert_text = 'test retry', alert_at = 'T3', alert_claimed_at = null where id = 1");
    assert.equal(await c.fo.deliverSpansCheckAlert(), false);
    const o3 = await owed();
    assert.ok(o3.alert_text === "test retry" && o3.alert_claimed_at === null, `kept owed, unclaimed: ${JSON.stringify(o3)}`);
    assert.equal((await peer.fo.status()).spansCheck?.alertOwedSince, "T3", "a failed post still shows the alert owed");
    setSpansCheckAlertPoster(async (text) => {
      capture(text);
    });
    assert.equal(await peer.fo.deliverSpansCheckAlert(), true);
    assert.equal(alerts.at(-1), "test retry");
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "nothing owed any more");
    // Slack took the alert but marking it delivered fails (the row is locked past the 2s lock_timeout, as a
    // dropped database write would): the posting process never posts it again, and no other process can either.
    const blockClear = async () => {
      const locker = await pool.connect();
      await locker.query("begin");
      await locker.query("select 1 from fo_spans_check where id = 1 for update");
      return async () => {
        await locker.query("rollback");
        locker.release();
      };
    };
    let unblock: (() => Promise<void>) | null = null;
    setSpansCheckAlertPoster(async (text) => {
      capture(text);
      unblock = await blockClear();
    });
    // (a) No retries within the run: the clear fails once; the alert stays owed under this process's claim.
    alerts.length = 0;
    c.fo.spansAlertClearWaitsMs = [];
    await pool.query("update fo_spans_check set alert_text = 'test clear fails', alert_at = 'T4', alert_claimed_at = null where id = 1");
    assert.equal(await c.fo.deliverSpansCheckAlert(), true, "posted (the clear failed afterwards)");
    await unblock!();
    const o4 = await owed();
    assert.ok(o4.alert_text === "test clear fails" && o4.alert_claimed_at !== null, `still owed, claimed by the poster: ${JSON.stringify(o4)}`);
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "another process leaves the claimed alert alone");
    // The posting process's next try clears it (without waiting for its own claim to run out) and posts nothing.
    assert.equal(await c.fo.deliverSpansCheckAlert(), false, "the next try only marks it delivered");
    assert.equal((await owed()).alert_text, "", "marked delivered by the next try");
    await pool.query("update fo_spans_check set alert_claimed_at = now() - interval '10 minutes' where id = 1");
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "nothing for another process to repost, even past the claim");
    assert.equal(await c.fo.deliverSpansCheckAlert(), false, "nor for the posting process");
    assert.deepEqual(alerts, ["test clear fails"], "one message only");
    // (b) The posting process retries the clear within its claim: the first try fails, a later one succeeds.
    alerts.length = 0;
    c.fo.spansAlertClearWaitsMs = [1_500];
    setSpansCheckAlertPoster(async (text) => {
      capture(text);
      const done = await blockClear();
      // Held past the first clear's lock_timeout (2s), released before the retry (2s + 1.5s).
      setTimeout(() => void done(), 2_700);
    });
    await pool.query("update fo_spans_check set alert_text = 'test clear retried', alert_at = 'T5', alert_claimed_at = null where id = 1");
    assert.equal(await c.fo.deliverSpansCheckAlert(), true);
    assert.equal((await owed()).alert_text, "", "the retry within the run marked it delivered");
    await pool.query("update fo_spans_check set alert_claimed_at = now() - interval '10 minutes' where id = 1");
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "nothing left for another process");
    assert.deepEqual(alerts, ["test clear retried"], "one message only (retried clear)");
    // The admin page's "Try sending now" (deliverSpansCheckAlert) and "Dismiss" (dismissSpansCheckAlert).
    setSpansCheckAlertPoster(async (text) => {
      capture(text);
    });
    alerts.length = 0;
    await pool.query("update fo_spans_check set alert_text = 'test send now', alert_at = 'T6', alert_claimed_at = null where id = 1");
    // Between scheduled retries (startSpansAlertRetry would wait), the button posts it at once.
    assert.equal(await peer.fo.deliverSpansCheckAlert(), true, "Try sending now posts the owed alert");
    assert.deepEqual([alerts, (await owed()).alert_text], [["test send now"], ""], "sent once, no longer owed");
    assert.equal(await peer.fo.deliverSpansCheckAlert(), false, "Try sending now with nothing owed sends nothing");
    await pool.query("update fo_spans_check set alert_text = 'test dismiss', alert_at = 'T7', alert_claimed_at = null where id = 1");
    assert.equal(await peer.fo.dismissSpansCheckAlert("T6"), false, "Dismiss of an older alert leaves the newer one owed");
    assert.equal((await owed()).alert_text, "test dismiss");
    assert.equal(await peer.fo.dismissSpansCheckAlert(""), false, "Dismiss without an alert_at drops nothing");
    assert.equal((await owed()).alert_text, "test dismiss");
    assert.equal(await peer.fo.dismissSpansCheckAlert("T7"), true, "Dismiss drops that alert");
    const o7 = await owed();
    assert.ok(o7.alert_text === "" && o7.alert_claimed_at === null, `dismissed: ${JSON.stringify(o7)}`);
    assert.equal((await c.fo.status()).spansCheck?.alertOwedSince, "", "status: nothing owed after Dismiss");
    assert.equal(await c.fo.deliverSpansCheckAlert(), false, "a dismissed alert is never posted");
    assert.equal(await peer.fo.dismissSpansCheckAlert("T7"), false, "a second Dismiss finds nothing");
    assert.deepEqual(alerts, ["test send now"], "Dismiss posted nothing");
    // Dismiss never waits for saves: fo_checkouts_state, events and items locked by an open save do not hold it.
    await pool.query("update fo_spans_check set alert_text = 'test dismiss locked', alert_at = 'T8', alert_claimed_at = null where id = 1");
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from fo_checkouts_state where id = 1 for update");
      await holder.query("lock table events, items in row exclusive mode");
      const t0 = Date.now();
      assert.equal(await peer.fo.dismissSpansCheckAlert("T8"), true, "Dismiss while a save holds its locks");
      assert.ok(Date.now() - t0 < 5_000, "Dismiss did not wait for the open save");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    // Both buttons' server actions are admin-only: each checks requireDatabaseMoveOwner before anything else.
    const actionsSrc = readFileSync(new URL("../src/app/admin/database-move/actions.ts", import.meta.url), "utf8");
    for (const name of ["sendSpansAlertNow", "dismissSpansAlert"]) {
      const body = actionsSrc.match(new RegExp(`export async function ${name}\\([^)]*\\) \\{\\n([^\\n]*)`));
      assert.ok(body, `server action ${name} exists`);
      assert.equal(body[1].trim(), "await requireDatabaseMoveOwner();", `server action ${name} checks the admin first`);
    }
    console.log("ok   admins can send an owed spans check alert now or dismiss it");
    // A streak alert still owed when a clean check comes (Slack down throughout) is kept, with "back to normal" after it.
    alerts.length = 0;
    slackDown = true;
    setSpansCheckAlertPoster(async (text) => {
      if (slackDown) throw new Error("test: Slack is down");
      capture(text);
    });
    assert.deepEqual((await c.fo.checkSpans())?.fixed, [], "clean check ends the streaks");
    await settle(c.fo);
    for (let i = 1; i <= 2; i++) {
      await pool.query("update fo_use_spans set uses = uses + 1 where item_id = 'TF-R1' and lvl = 4");
      assert.deepEqual((await c.fo.checkSpans())?.fixed, ["TF-R1"], `fixing check ${i} (Slack down)`);
      await settle(c.fo);
    }
    assert.deepEqual((await c.fo.checkSpans())?.fixed, [], "clean check while the streak alert is still owed");
    await settle(c.fo);
    assert.equal(alerts.length, 0, "nothing posted while Slack is down");
    slackDown = false;
    assert.deepEqual((await c.fo.checkSpans())?.fixed, [], "a later clean check (Slack back) delivers what is owed");
    await settle(c.fo);
    assert.equal(alerts.length, 1, `one message: ${JSON.stringify(alerts)}`);
    assert.match(alerts[0], /fix items 2 times in a row[\s\S]*TF-R1[\s\S]*back to normal/, "the streak alert, then back to normal");
    assert.equal((await owed()).alert_text, "", "nothing owed any more");
    setSpansCheckAlertPoster(undefined);
    await foMatchesEvents(pool, "spans repaired again", "TF-");
    a.fo.atStep = null;
    a.fo.spansCheckSize = null;
    console.log("ok   the daily check repairs spoiled spans and prev_d (only those items)");
  }
} finally {
  await cleanup();
  if (!(await a.fo.ready())) await a.fo.rebuild();
  await same("cleaned up");
  await pool.end();
}
console.log("test-fo-checkouts: all passed");
