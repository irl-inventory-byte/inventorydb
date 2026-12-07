// FO check-out rows (src/lib/store/fo-checkouts.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that every kind of save keeps fo_checkouts equal to the FO check-outs worked out from the events
// (including concurrent saves of one item and saves during a rebuild), and that field usage and each item's
// latest FO check-out read from the table give the same answers as from the events.
// Test rows use ids starting with TF- and are removed at the end.
import assert from "node:assert/strict";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import type { PoolClient } from "pg";
import { FO_COLS, FoCheckouts, READ_LOCK, foTypesSync, lockItems, type FoReadable } from "../src/lib/store/fo-checkouts";
import { refreshSpans } from "../src/lib/store/fo-spans";
import { typeSql } from "../src/lib/store/event-totals";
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
  // fo_use_days of the test items equal fo_checkouts added up per day, item, FO and hub, with the item's
  // current type and the open check-outs.
  const days = await pool.query(
    `with want as (
       select substr(f.occurred_at, 1, 10) as day, f.item_id, f.to_id, f.to_person, f.hub, f.from_hub,
         case when i.item_id is null then '' else ${typeSql("i")} end as item_type, count(*)::int as uses,
         coalesce(sum(case when next_at is null then 0 else greatest(0, extract(epoch from (next_at::timestamptz - f.occurred_at::timestamptz))) end), 0)::float8 as secs,
         (count(*) filter (where next_at is null))::int as open_n,
         coalesce(sum(extract(epoch from f.occurred_at::timestamptz)) filter (where next_at is null), 0)::float8 as open_s
       from fo_checkouts f left join items i on i.item_id = f.item_id where f.item_id like 'TF-%' group by 1, 2, 3, 4, 5, 6, 7),
     have as (select day, item_id, to_id, to_person, hub, from_hub, item_type, uses, secs, open_n, open_s
       from fo_use_days where item_id like 'TF-%' and uses <> 0)
     select count(*)::int as bad from (
       (select * from want except all select * from have) union all (select * from have except all select * from want)) d`,
  );
  assert.equal(days.rows[0].bad, 0, `${label}: fo_use_days differs from fo_checkouts in ${days.rows[0].bad} rows`);
  // prev_d and fo_use_spans kept by the saves equal the same worked out afresh for the whole items.
  const c = await pool.connect();
  try {
    await c.query("begin");
    const ids = (await c.query("select item_id from fo_use_days where item_id like 'TF-%' union select item_id from fo_use_spans where item_id like 'TF-%'")).rows.map((r) => r.item_id);
    await lockItems(c, ids);
    const snap = `select 'd' as k, day || '|' || item_id || '|' || to_id || '|' || to_person || '|' || hub || '|' || from_hub || '|' || coalesce(prev_d::text, '-') as v
        from fo_use_days where item_id like 'TF-%' and uses <> 0
      union all select 's', concat_ws('|', item_id, lvl, start, item_type, uses, secs, open_n, open_s, pairs, gaps::text)
        from fo_use_spans where item_id like 'TF-%'`;
    await c.query(`create temp table kept on commit drop as ${snap}`);
    await refreshSpans(c, ids.map((item_id) => ({ item_id, day: "" })));
    const sp = await c.query(
      `(select 'kept' as w, * from kept except all select 'kept', * from (${snap}) x)
       union all (select 'fresh', * from (${snap}) x except all select 'fresh', * from kept) order by 3, 1 limit 6`,
    );
    assert.equal(sp.rowCount, 0, `${label}: prev_d / fo_use_spans differ from a fresh rebuild: ${JSON.stringify(sp.rows)}`);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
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
          "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and objid = $1 and objsubid = 1",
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
} finally {
  await cleanup();
  if (!(await a.fo.ready())) await a.fo.rebuild();
  await same("cleaned up");
  await pool.end();
}
console.log("test-fo-checkouts: all passed");
