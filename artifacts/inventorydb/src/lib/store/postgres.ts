import { Pool, type PoolClient } from "pg";
import { TABS, type Row, type TabName } from "../schema";
import type { DeleteItemResult, TableBackend } from "./backend";

/**
 * Replit's own PostgreSQL database (DATABASE_URL): the same tables and columns as Supabase (db/schema.sql).
 *
 * Every table has a hidden `_seq` column that numbers rows in the order they were added; reads are sorted by
 * it, so "oldest first" works exactly like before. Rows copied from Supabase keep Supabase's _seq.
 *
 * The database sits next to the app, so reads take milliseconds: only the event history (~350K rows) is
 * kept between reads, and topped up with just the rows added since (the full table is read again only when
 * the row count shows rows were removed, after an event was edited, or every EVENTS_FULL_MS).
 */
const CHUNK = 500; // rows per insert statement (well under Postgres's 65,535 parameter limit)
const EVENTS_FULL_MS = 6 * 60 * 60 * 1000;

const tabs = Object.keys(TABS) as TabName[];
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

export function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, max: 8, idleTimeoutMillis: 30_000 });
  // An idle connection dropped by the server must not crash the process.
  pool.on("error", (err) => console.error("[postgres] idle connection error:", err.message));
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

  // ---- events: kept between reads ---------------------------------------------------------------
  private events: { rows: Row[]; maxSeq: number; at: number } | null = null;
  private eventsRead: Promise<Row[]> | null = null;

  private readEvents(): Promise<Row[]> {
    this.eventsRead ??= this.refreshEvents().finally(() => {
      this.eventsRead = null;
    });
    return this.eventsRead;
  }

  private async refreshEvents(): Promise<Row[]> {
    const kept = this.events;
    if (kept && Date.now() - kept.at < EVENTS_FULL_MS) {
      const [added, total] = await Promise.all([this.select("events", kept.maxSeq), this.count("events")]);
      if (this.events === kept && total === kept.rows.length + added.rows.length) {
        kept.rows.push(...added.rows);
        kept.maxSeq = Math.max(kept.maxSeq, added.maxSeq);
        return kept.rows;
      }
    }
    const full = await this.select("events");
    this.events = { rows: full.rows, maxSeq: full.maxSeq, at: Date.now() };
    return full.rows;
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
    // Events: a new array but the same row objects (nothing in the app edits event rows it read).
    if (tab === "events") return (await this.readEvents()).slice();
    return (await this.select(tab)).rows;
  }

  /** Forget the kept events after an edit or delete, so the next read is complete. */
  private forgetEvents() {
    this.events = null;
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
    try {
      await this.insert(this.pool, tab, rows, "update");
    } finally {
      if (tab === "events") this.forgetEvents();
    }
  }

  async getEventsByIds(ids: string[]): Promise<Row[]> {
    const wanted = [...new Set(ids.filter(Boolean))];
    if (!wanted.length) return [];
    const found = new Map<string, Row>();
    if (this.events) {
      const set = new Set(wanted);
      for (const row of this.events.rows) if (set.has(row.event_id)) found.set(row.event_id, { ...row });
    }
    const missing = wanted.filter((id) => !found.has(id));
    if (missing.length) {
      const cols = TABS.events.map(ident).join(", ");
      const res = await this.pool.query(`select ${cols} from events where event_id = any($1)`, [missing]);
      for (const r of res.rows) {
        const row = this.toRow("events", r);
        found.set(row.event_id, row);
      }
    }
    return wanted.map((id) => found.get(id)).filter((r): r is Row => r !== undefined);
  }

  async deleteRow(tab: TabName, id: string): Promise<void> {
    const trimmed = id.trim();
    if (!trimmed) return;
    try {
      await this.pool.query(`delete from ${ident(tab)} where ${ident(TABS[tab][0])} = $1`, [trimmed]);
    } finally {
      if (tab === "events") this.forgetEvents();
    }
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
      this.forgetEvents();
    }
  }
}
