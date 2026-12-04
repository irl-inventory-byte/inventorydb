import { Pool, type PoolClient } from "pg";
import { TABS, type Row, type TabName } from "../schema";
import type {
  CountDim,
  DeleteItemResult,
  EventCount,
  EventFilter,
  EventPage,
  FieldBoardRow,
  FoUseStats,
  LatestOptions,
  ReceiptPage,
  ReceiptQuery,
  TableBackend,
} from "./backend";
import { RECEIPT_GROUP_COLS, isEmptyQuery } from "./event-query";

/**
 * Replit's own PostgreSQL database (DATABASE_URL): the same tables and columns as Supabase (db/schema.sql).
 *
 * Every table has a hidden `_seq` column that numbers rows in the order they were added; reads are sorted by
 * it, so "oldest first" works exactly like before. Rows copied from Supabase keep Supabase's _seq.
 *
 * The database sits next to the app, so every read goes straight to it; nothing is kept between reads. The
 * events table (5 lakh rows a day expected) is never read whole: pages count in SQL (countEvents), look up
 * each item's newest event (latestPerItem) or read just the rows they show (queryEvents).
 */
const CHUNK = 500; // rows per insert statement (well under Postgres's 65,535 parameter limit)

const tabs = Object.keys(TABS) as TabName[];
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const EVENT_COLS = TABS.events.map((c) => `e.${ident(c)}`).join(", ");

/** An item's type as the app sees it (blank / unknown types are SD cards), for items aliased `a`. */
const typeSql = (a: string) =>
  `(case when ${a}.item_type in ('rig', 'mobile', 'power_bank') then ${a}.item_type else 'sd_card' end)`;

/** Every timestamp is stored as YYYY-MM-DDTHH:MM:SS+05:30, so the IST day and hour are plain slices. */
const DIM_SQL: Record<CountDim, string> = {
  day: "substr(e.occurred_at, 1, 10)",
  hour: "(substr(e.occurred_at, 12, 2)::int)::text",
  action: "e.action",
  status_after: "e.status_after",
  from_id: "e.from_id",
  to_id: "e.to_id",
  from_person: "e.from_person",
  to_person: "e.to_person",
  hub: "e.hub",
  from_hub: "e.from_hub",
  item_id: "e.item_id",
  item_type: `(case when i.item_id is null then '' else ${typeSql("i")} end)`,
};

const whereSql = (where: string[]) => (where.length ? ` where ${where.join(" and ")}` : "");

/** SQL conditions (and their parameters) for an EventFilter, on the events table aliased `a`. */
function eventWhere(f: EventFilter, params: unknown[], a: string): string[] {
  const where: string[] = [];
  const add = (sql: (p: string) => string, value: unknown) => {
    params.push(value);
    where.push(sql(`$${params.length}`));
  };
  const list = (l: string[]) => [...new Set(l)];
  if (f.itemIds) add((p) => `${a}.item_id = any(${p})`, list(f.itemIds));
  if (f.batchIds) add((p) => `${a}.batch_id = any(${p})`, list(f.batchIds));
  if (f.eventIds) add((p) => `${a}.event_id = any(${p})`, list(f.eventIds));
  if (f.actions) add((p) => `${a}.action = any(${p})`, list(f.actions));
  if (f.notActions?.length) add((p) => `not (${a}.action = any(${p}))`, list(f.notActions));
  if (f.statuses) add((p) => `${a}.status_after = any(${p})`, list(f.statuses));
  if (f.people) add((p) => `(${a}.from_id = any(${p}) or ${a}.to_id = any(${p}))`, list(f.people));
  if (f.alsoPeople) add((p) => `(${a}.from_id = any(${p}) or ${a}.to_id = any(${p}))`, list(f.alsoPeople));
  if (f.fromIds) add((p) => `${a}.from_id = any(${p})`, list(f.fromIds));
  if (f.toIds) add((p) => `${a}.to_id = any(${p})`, list(f.toIds));
  if (f.hubs) add((p) => `${a}.hub = any(${p})`, list(f.hubs));
  if (f.anyHubs) add((p) => `(${a}.hub = any(${p}) or ${a}.from_hub = any(${p}))`, list(f.anyHubs));
  if (f.recordedBy) add((p) => `lower(${a}.recorded_by) = any(${p})`, list(f.recordedBy));
  if (f.since !== undefined) add((p) => `${a}.occurred_at >= ${p}`, f.since);
  if (f.until !== undefined) add((p) => `${a}.occurred_at < ${p}`, f.until);
  if (f.itemTypes) add((p) => `${a}.item_id in (select t.item_id from items t where ${typeSql("t")} = any(${p}))`, list(f.itemTypes));
  return where;
}

export function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, max: 8, idleTimeoutMillis: 30_000 });
  // An idle connection dropped by the server must not crash the process.
  pool.on("error", (err) => console.error("[postgres] idle connection error:", err.message));
  // Queries over a second are logged (the events table is large; this shows which read needs an index).
  const query = pool.query.bind(pool) as (text: string, values?: unknown[]) => Promise<unknown>;
  pool.query = (async (text: string, values?: unknown[]) => {
    const started = performance.now();
    try {
      return await query(text, values);
    } finally {
      const ms = Math.round(performance.now() - started);
      if (ms > 1000) console.warn(`[postgres] slow query ${ms} ms: ${String(text).replace(/\s+/g, " ").trim().slice(0, 200)}`);
    }
  }) as typeof pool.query;
  return pool;
}

export class PostgresBackend implements TableBackend {
  constructor(private pool: Pool) {}

  /** Every column of the tab as text, nothing else; a missing value is blank (same as the Supabase backend). */
  private clean(tab: TabName, rows: Row[]): string[][] {
    const columns = TABS[tab];
    return rows.map((r) => columns.map((c) => (r[c] === undefined || r[c] === null ? "" : String(r[c]))));
  }

  private toRow(tab: TabName, r: Record<string, unknown>): Row {
    const row: Row = {};
    for (const c of TABS[tab]) row[c] = r[c] === null || r[c] === undefined ? "" : String(r[c]);
    return row;
  }

  /** The tables are created with db/schema.sql. This only checks they are there. */
  async ensureTabs() {
    const res = await this.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1)",
      [tabs],
    );
    const have = new Set(res.rows.map((r) => r.table_name));
    const missing = tabs.filter((t) => !have.has(t));
    if (missing.length) throw new Error(`The database is missing these tables: ${missing.join(", ")}. Run db/schema.sql.`);
  }

  private async count(tab: TabName): Promise<number> {
    const res = await this.pool.query<{ n: string }>(`select count(*)::text as n from ${ident(tab)}`);
    return Number(res.rows[0].n);
  }

  /** All rows (or those added after `afterSeq`), oldest first. */
  private async select(tab: TabName, afterSeq = 0): Promise<{ rows: Row[]; maxSeq: number }> {
    const cols = TABS[tab].map(ident).join(", ");
    const res = await this.pool.query(`select ${cols}, _seq from ${ident(tab)} where _seq > $1 order by _seq`, [afterSeq]);
    let maxSeq = afterSeq;
    const rows = res.rows.map((r: Record<string, unknown>) => {
      const seq = Number(r._seq);
      if (seq > maxSeq) maxSeq = seq;
      return this.toRow(tab, r);
    });
    return { rows, maxSeq };
  }

  async readAll(tab: TabName): Promise<Row[]> {
    // The events table is far too big to read whole (5 lakh rows a day). Use queryEvents / countEvents /
    // latestPerItem instead; reading it all is a bug, so it fails loudly.
    if (tab === "events") throw new Error("Reading the whole events table is not allowed: use a targeted event query.");
    return (await this.select(tab)).rows;
  }

  private async insert(client: Pool | PoolClient, tab: TabName, rows: Row[], onConflict: "error" | "update") {
    const columns = TABS[tab];
    const key = columns[0];
    let list = this.clean(tab, rows);
    if (onConflict === "update") {
      // The same key twice in one statement is refused by Postgres, so the last one wins.
      const byKey = new Map<string, string[]>();
      for (const r of list) {
        byKey.delete(r[0]);
        byKey.set(r[0], r);
      }
      list = [...byKey.values()];
    }
    const cols = columns.map(ident).join(", ");
    const update = columns
      .slice(1)
      .map((c) => `${ident(c)} = excluded.${ident(c)}`)
      .join(", ");
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      const params: string[] = [];
      const values = part
        .map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(", ")})`)
        .join(", ");
      const tail =
        onConflict === "update"
          ? ` on conflict (${ident(key)}) do ${update ? `update set ${update}` : "nothing"}`
          : "";
      await client.query(`insert into ${ident(tab)} (${cols}) values ${values}${tail}`, params);
    }
  }

  async append(tab: TabName, rows: Row[]) {
    if (!rows.length) return;
    await this.insert(this.pool, tab, rows, "error");
  }

  /** Update rows whose key exists, add the rest. Existing rows keep their place in the order. */
  async upsert(tab: TabName, rows: Row[]) {
    if (!rows.length) return;
    await this.insert(this.pool, tab, rows, "update");
  }

  /** Only the matching events, straight from the database (indexed: item_id, batch_id, occurred_at). */
  async queryEvents(q: EventPage): Promise<Row[]> {
    if (isEmptyQuery(q)) return [];
    const params: unknown[] = [];
    const where = eventWhere(q, params, "e");
    const timeCol = q.byRecorded ? "recorded_at" : q.byTime ? "occurred_at" : "";
    let tail = timeCol
      ? ` order by e.${timeCol}${q.newestFirst ? " desc" : ""}, e._seq`
      : ` order by e._seq${q.newestFirst ? " desc" : ""}`;
    if (q.limit !== undefined) tail += ` limit ${Math.max(0, Math.floor(q.limit))}`;
    if (q.offset) tail += ` offset ${Math.max(0, Math.floor(q.offset))}`;
    const res = await this.pool.query(`select ${EVENT_COLS} from events e${whereSql(where)}${tail}`, params);
    return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
  }

  /** Matching events counted per group, worked out inside the database. */
  async countEvents(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]> {
    if (isEmptyQuery(f)) return [];
    const params: unknown[] = [];
    const where = eventWhere(f, params, "e");
    const needItem = by.includes("item_type");
    const exprs = by.map((d) => `${DIM_SQL[d]} as ${ident(d)}`);
    const sql =
      `select ${[...exprs, "count(*)::int as n"].join(", ")} from events e` +
      (needItem ? " left join items i on i.item_id = e.item_id" : "") +
      whereSql(where) +
      (by.length ? ` group by ${by.map((_, i) => i + 1).join(", ")}` : "");
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => {
      const row = { n: Number(r.n) } as EventCount;
      for (const d of by) row[d] = r[d] === null || r[d] === undefined ? "" : String(r[d]);
      return row;
    });
  }

  /** The newest (or oldest) matching event of each item: one index lookup per item. */
  async latestPerItem(f: EventFilter, opts: LatestOptions): Promise<Row[]> {
    if (isEmptyQuery(f) || (opts.itemIds && !opts.itemIds.length)) return [];
    const params: unknown[] = [];
    const { itemTypes, ...rest } = f;
    const outer: string[] = [];
    if (opts.itemIds) {
      params.push([...new Set(opts.itemIds)]);
      outer.push(`x.item_id = any($${params.length})`);
    }
    if (itemTypes) {
      params.push([...new Set(itemTypes)]);
      outer.push(`${typeSql("x")} = any($${params.length})`);
    }
    const where = eventWhere(rest, params, "e");
    where.unshift("e.item_id = x.item_id");
    const dir = opts.first ? "asc" : "desc";
    const order = opts.by === "time" ? `e.occurred_at ${dir}, e._seq ${dir}` : `e._seq ${dir}`;
    const sql =
      `select l.* from items x cross join lateral (select ${EVENT_COLS} from events e${whereSql(where)} ` +
      `order by ${order} limit 1) l${whereSql(outer)}`;
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
  }

  /** FO check-outs per item, and how long each lasted (until the item next moved, or until `now`). */
  async foUse(f: EventFilter, now: string): Promise<FoUseStats[]> {
    if (isEmptyQuery(f)) return [];
    const params: unknown[] = [];
    const where = eventWhere({ ...f, actions: ["check_out"], statuses: ["with_fo"] }, params, "c");
    params.push(now);
    const nowP = `$${params.length}`;
    const sql = `
      select c.item_id,
        count(*)::int as uses,
        coalesce(sum(greatest(0, extract(epoch from (coalesce(nx.occurred_at, ${nowP})::timestamptz - c.occurred_at::timestamptz)))), 0)::float8 as secs,
        count(distinct case when c.to_id <> '' then c.to_id else c.to_person end)::int as fos
      from events c
      left join lateral (
        select n.occurred_at from events n
        where n.item_id = c.item_id and n.action <> 'correct' and (n.occurred_at, n._seq) > (c.occurred_at, c._seq)
        order by n.occurred_at, n._seq limit 1
      ) nx on true
      ${whereSql(where)}
      group by c.item_id`;
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => ({
      item_id: String(r.item_id),
      uses: Number(r.uses),
      ms: Number(r.secs) * 1000,
      fos: Number(r.fos),
    }));
  }

  /** The rig field leaderboard (rig-metrics fieldLeaderboard), worked out in the database. */
  async fieldBoard(rigIds: string[]): Promise<FieldBoardRow[]> {
    if (!rigIds.length) return [];
    const sql = `
      with steps as (
        select e.item_id, e.occurred_at::timestamptz as t, 0 as src, e._seq as seq,
          case when e.action = 'check_out' and e.status_after in ('with_fo', 'traveling') then 'out'
               when e.action = 'check_out' then 'reset'
               else 'in' end as kind,
          case when e.action = 'check_out' then e.to_id else e.from_id end as person
        from events e
        where e.item_id = any($1)
          and ((e.action = 'check_out' and e.status_after in ('with_fo', 'traveling', 'with_internal'))
            or (e.action = 'receive' and e.status_after = 'in_stock'))
        union all
        select q.item_id, q.recorded_at::timestamptz, 1, q._seq, q.qc_status, ''
        from qc_checks q
        where q.item_id = any($1) and q.qc_status in ('pass', 'fail') and q.recorded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
      ),
      moves as (
        select s.*, lag(kind) over w as prev_kind, lag(person) over w as prev_person
        from steps s where kind in ('out', 'reset', 'in')
        window w as (partition by item_id order by t, src, seq)
      ),
      chain as (
        select item_id, t, src, seq, kind, person from steps where kind <> 'in'
        union all
        select item_id, t, src, seq, 'ret', person from moves
        where kind = 'in' and prev_kind = 'out' and prev_person <> '' and prev_person = person
      ),
      results as (
        select kind, person, lead(kind) over (partition by item_id order by t, src, seq) as next_kind from chain
      )
      select person as person_id,
        count(*) filter (where kind = 'out')::int as checkouts,
        count(*) filter (where kind = 'ret')::int as returned,
        count(*) filter (where kind = 'ret' and next_kind = 'pass')::int as qc_pass,
        count(*) filter (where kind = 'ret' and next_kind = 'fail')::int as qc_fail,
        count(*) filter (where kind = 'ret' and next_kind is null)::int as awaiting
      from results where kind in ('out', 'ret') and person <> ''
      group by person`;
    const res = await this.pool.query(sql, [[...new Set(rigIds)]]);
    return res.rows.map((r: Record<string, unknown>) => ({
      person_id: String(r.person_id),
      checkouts: Number(r.checkouts),
      returned: Number(r.returned),
      qcPass: Number(r.qc_pass),
      qcFail: Number(r.qc_fail),
      awaitingQc: Number(r.awaiting),
    }));
  }

  /**
   * One page of receipts. A batch's head is its first visible event (no visible event of the batch with a
   * lower _seq); index events (batch_id, _seq) keeps that check cheap.
   */
  async receipts(q: ReceiptQuery): Promise<ReceiptPage> {
    const empty = (l?: string[]) => l !== undefined && l.length === 0;
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    const scope = (a: string) => (q.itemTypes ? ` and ${eventWhere({ itemTypes: q.itemTypes }, params, a)[0]}` : "");
    const ids = (cond: string[], l: { batchIds?: string[]; notBatchIds?: string[] }) => {
      if (l.batchIds) cond.push(`h.batch_id = any(${p(l.batchIds)})`);
      if (l.notBatchIds?.length) cond.push(`not (h.batch_id = any(${p(l.notBatchIds)}))`);
    };
    // Parameters are only added for the parts of the SQL that are used (Postgres rejects unused ones).
    const nothing = [q.actions, q.anyHubs, q.people, q.names, q.batchIds].some(empty);
    const noGroups = empty(q.pool.batchIds);
    const where = (c: string[]) => (c.length ? ` where ${c.join(" and ")}` : "");
    const cols = RECEIPT_GROUP_COLS.map((c) => `coalesce(h.${ident(c)}, '') as ${ident(c)}`).join(", ");
    const headScopeE = scope("e");
    const headScopeB = scope("b");
    const f: string[] = [];
    if (!nothing) {
      if (q.actions) f.push(`h.action = any(${p(q.actions)})`);
      if (q.since !== undefined) f.push(`h.occurred_at >= ${p(q.since)}`);
      if (q.until !== undefined) f.push(`h.occurred_at < ${p(q.until)}`);
      if (q.anyHubs) {
        const v = p(q.anyHubs);
        f.push(`(h.hub = any(${v}) or h.from_hub = any(${v}))`);
      }
      if (q.people) {
        const v = p(q.people);
        f.push(`(h.from_id = any(${v}) or h.to_id = any(${v}))`);
      }
      if (q.names) {
        const v = p(q.names);
        f.push(`(btrim(coalesce(h.from_person, '')) = any(${v}) or btrim(coalesce(h.to_person, '')) = any(${v}))`);
      }
      ids(f, q);
      if (q.text) {
        const v = p(q.text);
        const has = (c: string) => `strpos(lower(coalesce(${c}, '')), ${v}) > 0`;
        f.push(
          `(${["h.batch_id", "h.from_person", "h.to_person", "h.recorded_by", "h.note"].map(has).join(" or ")}` +
            ` or exists (select 1 from events x where x.batch_id = h.batch_id${scope("x")} and ${has("x.item_id")}))`,
        );
      }
    }
    const pool: string[] = [];
    if (!noGroups) ids(pool, q.pool);
    const sql = `
      with h as materialized (
        select e.* from events e
        where e.batch_id <> ''${headScopeE}
          and not exists (select 1 from events b where b.batch_id = e.batch_id and b._seq < e._seq${headScopeB})
      )
      select json_build_object(
        'total', ${nothing ? "0" : `(select count(*) from h${where(f)})`},
        'rows', ${nothing ? "'[]'::json" : `(select coalesce(json_agg(r), '[]') from (
          select ${EVENT_COLS.replace(/\be\./g, "h.")},
            (select count(*) from events x where x.batch_id = h.batch_id${scope("x")}) as items
          from h${where(f)} order by h.occurred_at desc, h._seq
          limit ${Math.max(0, Math.floor(q.limit))} offset ${Math.max(0, Math.floor(q.offset))}) r)`},
        'groups', ${noGroups ? "'[]'::json" : `(select coalesce(json_agg(g), '[]') from (
          select distinct ${cols} from h${where(pool)}) g)`}
      ) as out`;
    const res = await this.pool.query<{ out: { total: number; rows: Record<string, unknown>[]; groups: Row[] } }>(sql, params);
    const out = res.rows[0].out;
    return {
      total: Number(out.total),
      rows: out.rows.map((r) => ({ head: this.toRow("events", r), items: Number(r.items) })),
      groups: out.groups,
    };
  }

  async getEventsByIds(ids: string[]): Promise<Row[]> {
    const wanted = [...new Set(ids.filter(Boolean))];
    if (!wanted.length) return [];
    const res = await this.pool.query(`select ${EVENT_COLS} from events e where e.event_id = any($1)`, [wanted]);
    const found = new Map<string, Row>();
    for (const r of res.rows) {
      const row = this.toRow("events", r);
      found.set(row.event_id, row);
    }
    return wanted.map((id) => found.get(id)).filter((r): r is Row => r !== undefined);
  }

  async deleteRow(tab: TabName, id: string): Promise<void> {
    const trimmed = id.trim();
    if (!trimmed) return;
    await this.pool.query(`delete from ${ident(tab)} where ${ident(TABS[tab][0])} = $1`, [trimmed]);
  }

  /** Permanent deletion of one item and its history, both or neither (one transaction). */
  async deleteItemAndHistory(itemId: string): Promise<DeleteItemResult> {
    if (!itemId.trim()) throw new Error("An item ID is required.");
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const found = await client.query("select 1 from items where item_id = $1", [itemId]);
      if (!found.rowCount) throw new Error("Item not found. Nothing was deleted.");
      const ev = await client.query("delete from events where item_id = $1", [itemId]);
      const it = await client.query("delete from items where item_id = $1", [itemId]);
      await client.query("commit");
      return { deletedItems: it.rowCount ?? 0, deletedEvents: ev.rowCount ?? 0 };
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
