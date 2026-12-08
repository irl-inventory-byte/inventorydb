// Shared checks for the DB tests: each kept table compared with a from-scratch recount of the same events.
// Used by test-event-totals, test-fo-checkouts, test-item-summaries and test-receipts (on their own test rows)
// and by test-rebuild-saves (on every row, after all four rebuilds ran alongside saves). Each throws (assert) on
// the first difference.
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { PostgresBackend } from "../src/lib/store/postgres";
import { DAY_TABLES, TOTAL_TABLES, typeSql } from "../src/lib/store/event-totals";
import { FO_COLS, lockItems } from "../src/lib/store/fo-checkouts";
import { refreshSpans } from "../src/lib/store/fo-spans";
import { LATEST_KINDS, summaryFor } from "../src/lib/store/item-summaries";
import { fieldLeaderboard } from "../src/lib/rig-metrics";
import type { Item, ItemEvent, QcCheck, Row } from "../src/lib/schema";
import type { EventFilter, FieldBoardRow, LatestOptions, ReceiptPage, ReceiptQuery } from "../src/lib/store/backend";

// ---- Event totals (event-totals.ts) ----

/**
 * Both hourly totals tables equal the events, per hour and group of every column they keep: of the hours in
 * [from, to) (YYYY-MM-DDTHH, IST), or of every hour when no range is given.
 */
export async function totalsMatchEvents(pool: Pool, label: string, range?: { from: string; to: string }) {
  for (const { table, cols } of TOTAL_TABLES) {
    const src: Record<string, string> = {
      item_type: `(case when i.item_id is null then '' else ${typeSql("i")} end)`,
      recorded_by: "lower(e.recorded_by)",
    };
    const list = ["hour", ...cols].join(", ");
    const raw = cols.map((c) => `${src[c] ?? `e.${c}`} as ${c}`).join(", ");
    const params = range ? [`${range.from}:00:00+05:30`, `${range.to}:00:00+05:30`, range.from, range.to] : [];
    const res = await pool.query(
      `with r as (select substr(e.occurred_at, 1, 13) as hour, ${raw}, count(*)::bigint as n
                  from events e left join items i on i.item_id = e.item_id
                  ${range ? "where e.occurred_at >= $1 and e.occurred_at < $2" : ""}
                  group by ${["hour", ...cols].map((_, i) => i + 1).join(", ")}),
            t as (select ${list}, sum(n)::bigint as n from ${table} ${range ? "where hour >= $3 and hour < $4" : ""}
                  group by ${list} having sum(n) <> 0)
       select count(*)::int as bad from r full join t using (${list}) where coalesce(r.n, 0) <> coalesce(t.n, 0)`,
      params,
    );
    const where = range ? `the events of ${range.from}${range.to > range.from ? `..${range.to}` : ""}` : "the events";
    assert.equal(res.rows[0].bad, 0, `${label}: ${table} differs from ${where} in ${res.rows[0].bad} groups`);
  }
}

/** Each copy of the totals equals its hourly table added up: over all time, or per day. */
export async function totalsCopiesMatch(pool: Pool, label: string) {
  const copies = [
    ...TOTAL_TABLES.map((t) => ({ source: t.table, table: t.all, day: false, cols: t.cols })),
    ...DAY_TABLES.map((t) => ({ source: "event_totals", table: t.table, day: true, cols: t.cols })),
  ];
  for (const { source, table, day, cols } of copies) {
    const list = [...(day ? ["day"] : []), ...cols].join(", ");
    const sel = [...(day ? ["substr(hour, 1, 10) as day"] : []), ...cols].join(", ");
    const res = await pool.query(
      `with h as (select ${sel}, sum(n)::bigint as n from ${source} group by ${list} having sum(n) <> 0),
            a as (select ${list}, n::bigint as n from ${table} where n <> 0)
       select count(*)::int as bad from h full join a using (${list}) where coalesce(h.n, 0) <> coalesce(a.n, 0)`,
    );
    assert.equal(res.rows[0].bad, 0, `${label}: ${table} differs from ${source} in ${res.rows[0].bad} groups`);
  }
}

// ---- Field usage (fo-checkouts.ts, fo-spans.ts) ----

/**
 * fo_checkouts, fo_use_days and fo_use_spans (with prev_d) of the items / events whose ids start with `prefix`
 * equal the same worked out afresh from the events.
 */
export async function foMatchesEvents(pool: Pool, label: string, prefix: string) {
  const like = `${prefix}%`;
  const cols = FO_COLS.join(", ");
  const res = await pool.query(
    `with want as (
       select c.event_id, c.item_id, c.occurred_at, c._seq as seq, c.to_id, c.to_person, c.hub, c.from_hub,
         nx.occurred_at as next_at, nx._seq as next_seq
       from events c left join lateral (
         select n.occurred_at, n._seq from events n
         where n.item_id = c.item_id and n.action <> 'correct' and (n.occurred_at, n._seq) > (c.occurred_at, c._seq)
         order by n.occurred_at, n._seq limit 1) nx on true
       where c.event_id like $1 and c.action = 'check_out' and c.status_after = 'with_fo'),
     have as (select ${cols} from fo_checkouts where event_id like $1)
     select count(*)::int as bad from (
       (select * from want except all select * from have) union all (select * from have except all select * from want)) d`,
    [like],
  );
  assert.equal(res.rows[0].bad, 0, `${label}: fo_checkouts differs from the events in ${res.rows[0].bad} rows`);
  // fo_use_days equal fo_checkouts added up per day, item, FO and hub, with the item's current type and the open
  // check-outs.
  const days = await pool.query(
    `with want as (
       select substr(f.occurred_at, 1, 10) as day, f.item_id, f.to_id, f.to_person, f.hub, f.from_hub,
         case when i.item_id is null then '' else ${typeSql("i")} end as item_type, count(*)::int as uses,
         coalesce(sum(case when next_at is null then 0 else greatest(0, extract(epoch from (next_at::timestamptz - f.occurred_at::timestamptz))) end), 0)::float8 as secs,
         (count(*) filter (where next_at is null))::int as open_n,
         coalesce(sum(extract(epoch from f.occurred_at::timestamptz)) filter (where next_at is null), 0)::float8 as open_s
       from fo_checkouts f left join items i on i.item_id = f.item_id where f.item_id like $1 group by 1, 2, 3, 4, 5, 6, 7),
     have as (select day, item_id, to_id, to_person, hub, from_hub, item_type, uses, secs, open_n, open_s
       from fo_use_days where item_id like $1 and uses <> 0)
     select count(*)::int as bad from (
       (select * from want except all select * from have) union all (select * from have except all select * from want)) d`,
    [like],
  );
  assert.equal(days.rows[0].bad, 0, `${label}: fo_use_days differs from fo_checkouts in ${days.rows[0].bad} rows`);
  // prev_d and fo_use_spans kept by the saves equal the same worked out afresh for the whole items (in a
  // transaction that is rolled back).
  const c = await pool.connect();
  try {
    await c.query("begin");
    const ids = (await c.query("select item_id from fo_use_days where item_id like $1 union select item_id from fo_use_spans where item_id like $1", [like])).rows.map((r) => r.item_id);
    await lockItems(c, ids);
    const snap = `select 'd' as k, day || '|' || item_id || '|' || to_id || '|' || to_person || '|' || hub || '|' || from_hub || '|' || coalesce(prev_d::text, '-') as v
        from fo_use_days where item_id like $1 and uses <> 0
      union all select 's', concat_ws('|', item_id, lvl, start, item_type, uses, secs, open_n, open_s, pairs, gaps::text)
        from fo_use_spans where item_id like $1`;
    // `create table ... as` takes no parameters: the prefix is inlined (test prefixes only, quotes doubled).
    const kept = snap.replaceAll("$1", `'${like.replaceAll("'", "''")}'`);
    await c.query(`create temp table kept on commit drop as ${kept}`);
    await refreshSpans(c, ids.map((item_id) => ({ item_id, day: "" })));
    const sp = await c.query(
      `(select 'kept' as w, * from kept except all select 'kept', * from (${snap}) x)
       union all (select 'fresh', * from (${snap}) x except all select 'fresh', * from kept) order by 3, 1 limit 6`,
      [like],
    );
    assert.equal(sp.rowCount, 0, `${label}: prev_d / fo_use_spans differ from a fresh rebuild: ${JSON.stringify(sp.rows)}`);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

// ---- Item summaries (item-summaries.ts, rig-board.ts) ----

/** The backend's private direct reads, to compare the summaries with. */
type RawReads = {
  latestRaw(f: EventFilter, o: LatestOptions): Promise<Row[]>;
  latestFromSummary(s: ReturnType<typeof summaryFor>, t?: string[], ids?: string[]): Promise<Row[]>;
  fieldBoardRaw(ids: string[]): Promise<FieldBoardRow[]>;
};

const latestIds = (rows: Row[]) => rows.map((r) => `${r.item_id}=${r.event_id}${r.note ? `/${r.note}` : ""}`).sort();

/**
 * For the items (and QC results) whose ids start with `prefix`: item_latest and item_person_latest (each kind,
 * also per item type, and for each list in `people`) give the same answers as reading the events directly, and
 * the leaderboard (rig_board) the same as from the events and as the in-memory rules. Returns the leaderboard
 * row count.
 */
export async function summariesMatchEvents(
  db: PostgresBackend,
  pool: Pool,
  label: string,
  prefix: string,
  people: string[][],
): Promise<number> {
  const raw = db as unknown as RawReads;
  const like = `${prefix}%`;
  const items = (await pool.query("select item_id from items where item_id like $1 order by 1", [like])).rows.map((r) => r.item_id as string);
  for (const k of LATEST_KINDS) {
    const f: EventFilter = k.statuses ? { statuses: [...k.statuses] } : {};
    const o: LatestOptions = { by: k.by, first: k.first, itemIds: items };
    const s = summaryFor(f, o);
    assert.ok(s && "kind" in s && s.kind.kind === k.kind, `${k.kind} is answered by its summary`);
    assert.deepEqual(latestIds(await raw.latestFromSummary(s, undefined, items)), latestIds(await raw.latestRaw(f, o)), `${label}: kind ${k.kind}`);
    for (const t of [["rig"], ["mobile"]]) {
      assert.deepEqual(
        latestIds(await raw.latestFromSummary(s, t, items)),
        latestIds(await raw.latestRaw({ ...f, itemTypes: t }, o)),
        `${label}: kind ${k.kind}, ${t}`,
      );
    }
  }
  for (const p of people) {
    const f: EventFilter = { people: p };
    const o: LatestOptions = { by: "time", itemIds: items };
    assert.deepEqual(latestIds(await raw.latestFromSummary(summaryFor(f, o), undefined, items)), latestIds(await raw.latestRaw(f, o)), `${label}: people ${p}`);
  }
  // Every person row (not only the lists above): the item's newest event involving them, and how many there are.
  const persons = await pool.query(
    `with x as (select item_id, from_id as person, occurred_at, _seq, event_id from events where item_id like $1 and from_id <> ''
                union all
                select item_id, to_id, occurred_at, _seq, event_id from events where item_id like $1 and to_id <> '' and to_id <> from_id),
     want as (select distinct on (item_id, person) item_id, person, event_id, count(*) over (partition by item_id, person)::int as n
              from x order by item_id, person, occurred_at desc, _seq desc),
     have as (select item_id, person_id as person, event_id, n from item_person_latest where item_id like $1)
     select (select count(*)::int from want) as want,
            (select count(*)::int from ((select * from want except all select * from have)
                                        union all (select * from have except all select * from want)) d) as diff`,
    [like],
  );
  assert.equal(persons.rows[0].diff, 0, `${label}: item_person_latest rows (newest event, count) differ from a recount`);
  assert.ok(persons.rows[0].want > 0, `${label}: the items have people to check`);
  const board = (rows: FieldBoardRow[]) => rows.filter((r) => r.person_id.startsWith(prefix)).map((r) => JSON.stringify(r)).sort();
  const all = (await pool.query("select * from items where item_id like $1", [like])).rows as Item[];
  const rigs = all.filter((i) => i.item_type === "rig").map((i) => i.item_id);
  const fromRaw = board(await raw.fieldBoardRaw(rigs));
  assert.deepEqual(board(await db.fieldBoard(rigs)), fromRaw, `${label}: leaderboard`);
  const events = (await db.queryEvents({ itemIds: items })) as unknown as ItemEvent[];
  const checks = (await pool.query("select * from qc_checks where check_id like $1 order by _seq", [like])).rows as QcCheck[];
  assert.deepEqual(board(fieldLeaderboard(all, events, checks)), fromRaw, `${label}: leaderboard in memory`);
  return fromRaw.length;
}

// ---- Receipts (receipt-heads.ts) ----

const receiptNorm = (p: ReceiptPage) => ({
  total: p.total,
  rows: p.rows.map((r) => `${r.head.event_id}|${r.head.batch_id}|${r.items}`),
  groups: p.groups.map((g) => JSON.stringify(g)).sort(),
});

/** One Receipts page query gives the same receipts (and every head column) from the kept rows as from the events. */
export async function receiptsMatchEvents(db: PostgresBackend, label: string, q: ReceiptQuery): Promise<ReceiptPage> {
  const kept = await db.receipts(q);
  const raw = await db.receiptsFromEvents(q);
  assert.deepEqual(receiptNorm(kept), receiptNorm(raw), `${label}: receipts differ from the events`);
  assert.deepEqual(kept.rows.map((r) => r.head), raw.rows.map((r) => r.head), `${label}: head columns differ`);
  return kept;
}

/** receipt_groups and receipt_search agree with receipt_heads (they are kept in the same statement). */
export async function receiptSideTablesInStep(pool: Pool, label: string) {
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
