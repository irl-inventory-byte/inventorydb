import type { Pool } from "pg";
import type { Row, TabName } from "../schema";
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
import { countRows, foUseRows, itemTypeOf, latestRows, matchEvents, receiptRows } from "./event-query";
import { fieldLeaderboard } from "../rig-metrics";
import type { ItemEvent, QcCheck, Item } from "../schema";
import type { PostgresBackend } from "./postgres";
import type { SupabaseBackend } from "./supabase";

export type StoreState = "supabase" | "postgres";

/**
 * Sends every read and write to the database in use: Supabase until the move is switched over, then
 * Replit's database (PostgreSQL). Which one is in use is kept in the `store_switch` table in Replit's
 * database, so it survives restarts and publishes.
 *
 * For the move itself (store/move.ts) it can:
 *   - hold new writes for a moment (pause): they wait, they are not refused, and run once the switch is done,
 *     against whichever database is then in use;
 *   - keep a note of event rows edited and items deleted while on Supabase, so the final copy can include
 *     those changes (new events are found by their _seq).
 */
export class SwitchingBackend implements TableBackend {
  state: StoreState = "supabase";
  private ready: Promise<void>;

  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;
  private inFlight = 0;
  private idleWaiters: (() => void)[] = [];

  /** Changes on Supabase that a copy by _seq would miss. Null when nothing is being recorded. */
  journal: { editedEvents: Set<string>; deletedItems: Set<string> } | null = null;

  /** Called after the switch, so kept copies (CachedBackend) are dropped. */
  onSwitch: (() => void) | null = null;

  constructor(
    readonly supabase: SupabaseBackend,
    readonly postgres: PostgresBackend,
    readonly pool: Pool,
  ) {
    this.ready = this.loadState();
  }

  /**
   * Reads the state, retrying: if it can't be read, requests fail rather than guess (guessing "supabase"
   * after the switch would split the data between two databases).
   */
  private async loadState(): Promise<void> {
    let lastErr: unknown;
    for (let i = 0; i < 5; i++) {
      try {
        const res = await this.pool.query<{ state: string }>("select state from store_switch where id = 1");
        this.state = res.rows[0]?.state === "postgres" ? "postgres" : "supabase";
        console.log(`[store] using ${this.state === "postgres" ? "Replit database" : "Supabase"}`);
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
    this.ready = this.loadState(); // try again on the next request
    throw new Error(`Could not read which database is in use (store_switch): ${String(lastErr)}`);
  }

  private get active(): TableBackend {
    return this.state === "postgres" ? this.postgres : this.supabase;
  }

  async whenReady() {
    await this.ready;
  }

  // ---- write gate ---------------------------------------------------------------------------------

  /** Hold new writes and wait until the ones already running have finished. */
  async pause() {
    if (!this.gate) this.gate = new Promise((r) => (this.openGate = r));
    if (this.inFlight > 0) await new Promise<void>((r) => this.idleWaiters.push(r));
  }

  /** Let held writes go ahead. */
  resume() {
    const open = this.openGate;
    this.gate = null;
    this.openGate = null;
    open?.();
  }

  get paused() {
    return this.gate !== null;
  }

  /** Switch to Replit's database (writes must be paused); saved so a restart keeps it. */
  async switchTo(state: StoreState, by: string, details: string) {
    await this.pool.query(
      `insert into store_switch (id, state, switched_at, switched_by, details) values (1, $1, $2, $3, $4)
       on conflict (id) do update set state = excluded.state, switched_at = excluded.switched_at,
         switched_by = excluded.switched_by, details = excluded.details`,
      [state, new Date().toISOString(), by, details],
    );
    this.state = state;
    this.journal = null;
    if (state === "postgres") this.supabase.dropKept();
    this.onSwitch?.();
  }

  private async write<T>(fn: (b: TableBackend) => Promise<T>): Promise<T> {
    await this.ready;
    while (this.gate) await this.gate;
    this.inFlight++;
    try {
      return await fn(this.active);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  // ---- TableBackend ---------------------------------------------------------------------------------

  async ensureTabs() {
    await this.ready;
    return this.active.ensureTabs();
  }

  async hasAcknowledgment(batchId: string): Promise<boolean> {
    await this.ready;
    const backend = this.active;
    if (backend.hasAcknowledgment) return backend.hasAcknowledgment(batchId);
    return (await backend.readAll("acknowledgments")).some(row => row.batch_id === batchId);
  }

  async readAll(tab: TabName): Promise<Row[]> {
    await this.ready;
    return this.active.readAll(tab);
  }

  /** Only on Replit's database (Supabase has no such counters): then every refresh downloads, as before. */
  async changeMarks(): Promise<Map<string, string>> {
    await this.ready;
    return this.state === "postgres" ? this.postgres.changeMarks() : new Map();
  }

  commitQcIssue(events: Row[], items: Row[], issue: Row) {
    return this.write(async (b) => {
      if (issue.labels && b !== this.postgres) throw Error("Labels require PostgreSQL");
      if (!b.commitQcIssue) throw new Error("Storage does not support atomic QC checkout.");
      await b.commitQcIssue(events, items, issue);
    });
  }

  append(tab: TabName, rows: Row[]) {
    return this.write((b) => b.append(tab, rows));
  }

  upsert(tab: TabName, rows: Row[]) {
    return this.write(async (b) => {
      if (tab === "events" && b === this.supabase && this.journal) {
        for (const r of rows) if (r.event_id) this.journal.editedEvents.add(r.event_id);
      }
      return b.upsert(tab, rows);
    });
  }

  async getEventsByIds(ids: string[]): Promise<Row[]> {
    await this.ready;
    return this.active.getEventsByIds!(ids);
  }

  async lostAttachments(itemIds: string[]): Promise<Row[]> {
    await this.ready;
    const b = this.active;
    if (b.lostAttachments) return b.lostAttachments(itemIds);
    const ids = new Set(itemIds);
    return (await b.readAll("lost_attachments")).filter((r) => ids.has(r.item_id));
  }

  async lostAttachmentBody(attachmentId: string, part: "photo" | "pdf") {
    await this.ready;
    const b = this.active;
    if (b.lostAttachmentBody) return b.lostAttachmentBody(attachmentId, part);
    const row = (await b.readAll("lost_attachments")).find((r) => r.attachment_id === attachmentId);
    return row && { item_id: row.item_id, body: row[part] ?? "" };
  }

  // Event reads: the database's own (SQL) version when it has one; otherwise (Supabase, before the move)
  // the same answer worked out in memory from the whole table, as before the move.

  /** For a backend without SQL: every event row plus a lookup of each item's type. */
  private async inMemory(b: TableBackend) {
    const [rows, items] = await Promise.all([b.readAll("events"), b.readAll("items")]);
    const types = new Map(items.map((i) => [i.item_id, itemTypeOf(i)]));
    return { rows, typeOfItem: (id: string) => types.get(id) };
  }

  async queryEvents(q: EventPage): Promise<Row[]> {
    await this.ready;
    const b = this.active;
    if (b.queryEvents) return b.queryEvents(q);
    const { rows, typeOfItem } = await this.inMemory(b);
    return matchEvents(rows, q, typeOfItem);
  }

  async countEvents(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]> {
    await this.ready;
    const b = this.active;
    if (b.countEvents) return b.countEvents(f, by);
    const { rows, typeOfItem } = await this.inMemory(b);
    return countRows(rows, f, by, typeOfItem);
  }

  async latestPerItem(f: EventFilter, opts: LatestOptions): Promise<Row[]> {
    await this.ready;
    const b = this.active;
    if (b.latestPerItem) return b.latestPerItem(f, opts);
    const { rows, typeOfItem } = await this.inMemory(b);
    return latestRows(rows, f, opts, typeOfItem);
  }

  async foUse(f: EventFilter, now: string): Promise<FoUseStats[]> {
    await this.ready;
    const b = this.active;
    if (b.foUse) return b.foUse(f, now);
    const { rows, typeOfItem } = await this.inMemory(b);
    return foUseRows(rows, f, now, typeOfItem);
  }

  async fieldBoard(rigIds: string[]): Promise<FieldBoardRow[]> {
    await this.ready;
    const b = this.active;
    if (b.fieldBoard) return b.fieldBoard(rigIds);
    const ids = new Set(rigIds);
    const [events, items, checks] = await Promise.all([
      b.readAll("events"),
      b.readAll("items"),
      b.readAll("qc_checks").catch(() => []),
    ]);
    const rigs = (items as unknown as Item[]).filter((i) => ids.has(i.item_id));
    return fieldLeaderboard(rigs, events as unknown as ItemEvent[], checks as unknown as QcCheck[]);
  }

  async receipts(q: ReceiptQuery): Promise<ReceiptPage> {
    await this.ready;
    const b = this.active;
    if (b.receipts) return b.receipts(q);
    const { rows, typeOfItem } = await this.inMemory(b);
    return receiptRows(rows, q, typeOfItem);
  }

  deleteRow(tab: TabName, id: string) {
    return this.write(async (b) => {
      if (tab === "events" && b === this.supabase && this.journal) this.journal.editedEvents.add(id.trim());
      return b.deleteRow!(tab, id);
    });
  }

  deleteItemAndHistory(itemId: string): Promise<DeleteItemResult> {
    return this.write(async (b) => {
      if (b === this.supabase && this.journal) this.journal.deletedItems.add(itemId);
      return b.deleteItemAndHistory!(itemId);
    });
  }
}
