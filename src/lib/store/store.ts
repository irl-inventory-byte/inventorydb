import { issuedBatches } from "../qc-swaps";
import {
  findInconsistencies,
  type Inconsistency,
} from "../consistency";
import type {
  Item,
  ItemEvent,
  LostAttachment,
  Row,
  TabName,
  TabRows,
} from "../schema";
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
import { matchScan, mobileAliases, scanIndex } from "../scan";
import { isDemoRigId } from "../rsm";
import { eventTime } from "../time";

// An item's type. Older rows without a type are SD cards. This was missing "power_bank" — every power
// bank item fell through to the "sd_card" case here, so a store narrowed to just {"power_bank"} (the
// Power Bank tab) filtered every power bank OUT (typeOf said "sd_card", which isn't in that set), while
// a store narrowed to just {"sd_card"} wrongly included every power bank IN. That's why a power bank
// could be added successfully (the write itself doesn't go through this function) but never appeared
// in the Power Bank tab's list afterward.
const typeOf = itemTypeOf;

// Normalizes an item_id for lookup so a stored ID that LOOKS identical to the one in a URL or click
// target, but isn't byte-for-byte identical (a non-breaking space instead of a regular one, an en-dash
// "–" or em-dash "—" instead of a hyphen "-", doubled spaces, or leading/trailing whitespace — all
// invisible on screen), still matches. This is what made some items (seen so far with power banks)
// 404 on both /inventory/[id] and its delete page even though the row plainly exists in the list: the
// exact-string match in getItem() silently failed on a character nobody could see was different.
const normalizeId = (id: string) =>
  id
    .replace(/[  -​  　]/g, " ") // NBSP and other invisible/odd spaces -> normal space
    .replace(/[‐-―−]/g, "-") // en-dash, em-dash, minus sign, etc. -> plain hyphen
    .replace(/\s+/g, " ") // collapse doubled/multiple spaces
    .trim();

export class Store {
  /**
   * @param types When set, only items of these types (and their events,
   *   hardware updates and QC checks) are returned. Writes are not filtered.
   */
  constructor(
    private backend: TableBackend,
    private types?: ReadonlySet<string>
  ) {}

  /**
   * The same store, limited to some item types. Used so each login only
   * sees the items it is allowed to (see lib/access.ts).
   */
  forTypes(types: readonly string[]): Store {
    const all = types.includes("sd_card") && types.includes("rig") && types.includes("mobile");
    return all && !this.types ? this : new Store(this.backend, new Set(types));
  }

  /** One inventory snapshot: permitted rows plus only the global count of hidden demo rigs. */
  async inventoryWithDemoCount() {
    const types = this.types;
    if (!this.backend.itemsWithHiddenDemoCount || (types && !types.has("rig"))) {
      return { items: await this.list("items"), hidden: 0 };
    }
    const { visible, hidden } = await this.backend.itemsWithHiddenDemoCount();
    const items = (types ? visible.filter((r) => types.has(typeOf(r))) : visible) as unknown as Item[];
    return { items, hidden };
  }

  async rigFleet() {
    const { items: visible, hidden } = await this.inventoryWithDemoCount();
    const items = visible.filter((i) => i.item_type === "rig");
    const shown = new Set(items.filter((i) => isDemoRigId(i.item_id)).map((i) => i.item_id));
    return { items, hidden, demos: shown.size + hidden };
  }

  async hasAcknowledgment(batchId: string): Promise<boolean> {
    if (this.backend.hasAcknowledgment) return this.backend.hasAcknowledgment(batchId);
    return (await this.backend.readAll("acknowledgments")).some(row => row.batch_id === batchId);
  }

  init() {
    return this.backend.ensureTabs();
  }

  /** Read a tab that may not exist yet (new tabs are created on first write). */
  private async readOptional(tab: TabName): Promise<Row[]> {
    try {
      return await this.backend.readAll(tab);
    } catch {
      return [];
    }
  }

  async list<T extends TabName>(
    tab: T
  ): Promise<TabRows[T][]> {
    // At 5 lakh events a day the history can't be held in memory: use events(), countEvents(),
    // latestPerItem() and friends, which work in the database.
    if (tab === "events") throw new Error('store.list("events") is not allowed: use a targeted event read.');
    // Acknowledgments, settings and SD card durations are not per-item (batch-keyed, a flat key-value
    // store, or just a submission log), so they are optional (the tab may not exist yet) but are never
    // filtered by item type below.
    const optional =
      tab === "hardware_updates" ||
      tab === "qc_checks" ||
      tab === "rig_reports" ||
      tab === "acknowledgments" ||
      tab === "lost_notes" ||
      tab === "lost_attachments" ||
      tab === "login_locations" ||
      tab === "audits" ||
      tab === "settings" ||
      tab === "sd_card_durations" ||
      tab === "attention_notes" ||
      tab === "delay_notes" ||
      tab === "travel_bookings" ||
      tab === "travel_expenses" ||
      tab === "hub_photos" ||
      tab === "qc_tracker";
    const rows = optional
      ? await this.readOptional(tab)
      : await this.backend.readAll(tab);

    if (
      tab === "acknowledgments" ||
      tab === "settings" ||
      tab === "sd_card_durations" ||
      tab === "attention_notes" ||
      tab === "delay_notes" ||
      tab === "login_locations" ||
      tab === "travel_bookings" ||
      tab === "travel_expenses" ||
      tab === "hub_photos" ||
      tab === "qc_tracker"
    )
      return rows as unknown as TabRows[T][];

    const types = this.types;
    if (!types) return rows as unknown as TabRows[T][];

    if (tab === "items") {
      return rows.filter((row) => types.has(typeOf(row))) as unknown as TabRows[T][];
    }

    if (optional) {
      // Keep rows that belong to a visible item.
      const visible = new Set(
        (await this.backend.readAll("items"))
          .filter((item) => types.has(typeOf(item)))
          .map((item) => item.item_id)
      );
      return rows.filter((row) => visible.has(row.item_id)) as unknown as TabRows[T][];
    }

    return rows as unknown as TabRows[T][];
  }

  /** Add rows to a tab, creating the tab first if it does not exist yet. */
  async appendRows<T extends TabName>(tab: T, rows: TabRows[T][]) {
    try {
      await this.backend.append(tab, rows as unknown as Row[]);
    } catch {
      await this.backend.ensureTabs();
      await this.backend.append(tab, rows as unknown as Row[]);
    }
  }

  upsert<T extends TabName>(
    tab: T,
    rows: Partial<TabRows[T]>[]
  ) {
    return this.backend.upsert(tab, rows as Row[]);
  }

  async getItem(itemId: string) {
    const items = await this.list("items");
    // Exact match first (fast path, and avoids any surprise when two different-looking ids would
    // otherwise normalize to the same thing). Falls back to a normalized match — see normalizeId's
    // comment for why that fallback is needed.
    return (
      items.find((item) => item.item_id === itemId) ??
      items.find((item) => normalizeId(item.item_id) === normalizeId(itemId))
    );
  }

  /**
   * When getItem() finds nothing — even after normalizeId's fallback — this is the next place to look:
   * every stored item_id that's close to the one being searched for (same text after lowercasing, one
   * contained in the other, or just a shared prefix), each shown with its length and raw hex code points
   * right next to the searched id's own. Used only to build a diagnostic "not found" page for admins —
   * never for an actual lookup — so a genuine mismatch (a trailing character, a different case, a typo
   * from an earlier bad add) is visible immediately on the page itself, instead of needing a screenshot
   * round-trip of some separate debug tool.
   */
  async findSimilarItemIds(itemId: string, limit = 8) {
    const items = await this.list("items");
    const needle = itemId.trim().toLowerCase();

    const scored = items
      .map((item) => {
        const id = item.item_id ?? "";
        const hay = id.trim().toLowerCase();
        let score = 0;
        if (hay === needle) score = 100; // shouldn't happen (getItem would've found it), but just in case
        else if (hay.includes(needle) || needle.includes(hay)) score = 80;
        else {
          let shared = 0;
          while (shared < hay.length && shared < needle.length && hay[shared] === needle[shared]) shared++;
          score = shared;
        }
        return { item, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const toHex = (s: string) => Array.from(s).map((ch) => ch.codePointAt(0)!.toString(16).padStart(4, "0")).join(" ");

    return {
      searched: { raw: itemId, length: itemId.length, hex: toHex(itemId) },
      candidates: scored.map(({ item }) => ({
        item_id: item.item_id,
        length: item.item_id.length,
        hex: toHex(item.item_id),
        item_type: item.item_type,
      })),
    };
  }

  /**
   * Same as getItem, but forces a fresh read of "items" first — bypassing any cached copy from a
   * moment ago (see TableBackend.invalidate's comment). Use this where showing "not found" when the
   * item actually exists would be a real problem, e.g. the delete-confirmation page: a stale cache on a
   * different instance should never make a real item look deleted already.
   */
  async getItemFresh(itemId: string) {
    this.backend.invalidate?.("items");
    return this.getItem(itemId);
  }

  /**
   * Look up scanned/typed IDs, ignoring letter case. A mobile is also found by an IMEI in a QR code
   * ("IMEI1 - IMEI2"), its Asset Tag or its Serial. Return a map keyed by the requested IDs.
   */
  async getItemsByIds(ids: string[]) {
    const items = await this.list("items");

    const exact = new Map(
      items.map((item) => [item.item_id, item])
    );
    // Mobiles can also be found by their IMEI (QR code), Asset Tag or Serial. Power banks are stored
    // as "Power Bank - <number>" (see power-bank-actions.ts's ASSET_TAG_FORMAT), but the number alone
    // — what's usually written on the device or typed/scanned by hand — is accepted too.
    const aliases = new Map<string, string[]>();
    for (const item of items) {
      if (item.item_type === "mobile") {
        aliases.set(item.item_id, mobileAliases(item.attributes));
      } else if (item.item_type === "power_bank") {
        const m = /^Power Bank - (\d+)$/.exec(item.item_id);
        if (m) aliases.set(item.item_id, [m[1]]);
      }
    }
    const { byUpper, phones } = scanIndex(exact.keys(), aliases);

    const found = new Map<string, Item>();

    for (const id of ids) {
      const match = matchScan(id, (x) => exact.has(x), byUpper, phones);
      const item = match === undefined ? undefined : exact.get(match);

      if (item) {
        found.set(id, item);
      }
    }

    return found;
  }

  /**
   * Only the events with these ids (e.g. items.map(i => i.last_event_id)), not the whole events table.
   * Falls back to filtering a full list("events") if the backend has no targeted fetch, so this is always
   * safe to call. Respects the same item-type visibility as list("events").
   */
  async getEventsByIds(ids: string[]): Promise<ItemEvent[]> {
    const wanted = Array.from(new Set(ids.filter(Boolean)));
    if (!wanted.length) return [];

    if (!this.backend.getEventsByIds) return this.events({ eventIds: wanted });

    const rows = (await this.backend.getEventsByIds(wanted)) as unknown as ItemEvent[];
    const types = this.types;
    if (!types) return rows;

    // Keep only events of a currently-visible item.
    const visible = new Set(
      (await this.backend.readAll("items")).filter((item) => types.has(typeOf(item))).map((item) => item.item_id),
    );
    return rows.filter((e) => visible.has((e as unknown as Row).item_id));
  }

  /** Items of a currently visible type, out of `ids`. */
  private async visibleItemIds(ids: string[]): Promise<Set<string>> {
    const types = this.types;
    if (!types) return new Set(ids);
    const want = new Set(ids);
    return new Set(
      (await this.backend.readAll("items")).filter((i) => want.has(i.item_id) && types.has(typeOf(i))).map((i) => i.item_id),
    );
  }

  /**
   * The photo / PDF links attached to these items' Lost, Broken or Retired reports, oldest first — never the
   * whole table, and never inline file bodies on a backend that can avoid them (see TableBackend.lostAttachments).
   */
  async lostAttachments(itemIds: string[]): Promise<LostAttachment[]> {
    const visible = await this.visibleItemIds([...new Set(itemIds.filter(Boolean))]);
    if (!visible.size) return [];
    let rows: Row[];
    try {
      rows = this.backend.lostAttachments
        ? await this.backend.lostAttachments([...visible])
        : (await this.backend.readAll("lost_attachments")).filter((r) => visible.has(r.item_id));
    } catch {
      return []; // the tab may not exist yet
    }
    return rows as unknown as LostAttachment[];
  }

  /** One inline (legacy) attachment body, when its item is visible to this store. */
  async lostAttachmentBody(attachmentId: string, part: "photo" | "pdf"): Promise<string | undefined> {
    const found = this.backend.lostAttachmentBody
      ? await this.backend.lostAttachmentBody(attachmentId, part)
      : await this.readOptional("lost_attachments").then((rows) => {
          const row = rows.find((r) => r.attachment_id === attachmentId);
          return row && { item_id: row.item_id, body: row[part] ?? "" };
        });
    if (!found?.body || !(await this.visibleItemIds([found.item_id])).size) return undefined;
    return found.body;
  }

  /**
   * Permanently delete one row from a tab by its key (e.g. a delay note by note_id). Unlike items, this
   * is not restricted to admins here — the calling server action decides who may call it.
   */
  async deleteRow(tab: TabName, id: string): Promise<void> {
    if (!this.backend.deleteRow) {
      throw new Error("Deleting a row is not supported by the active storage backend.");
    }
    await this.backend.deleteRow(tab, id);
  }

  /** The filter with this store's item-type visibility added. */
  private scoped<F extends EventFilter>(f: F): F {
    const types = this.types;
    if (!types) return f;
    return { ...f, itemTypes: f.itemTypes ? f.itemTypes.filter((t) => types.has(t)) : [...types] };
  }

  /** For backends without SQL: every event row plus a lookup of each item's type. */
  private async inMemory() {
    const [rows, items] = await Promise.all([this.backend.readAll("events"), this.backend.readAll("items")]);
    const types = new Map(items.map((i) => [i.item_id, typeOf(i)]));
    return { rows, typeOfItem: (id: string) => types.get(id) };
  }

  /**
   * Only the events matching the query (by item, batch, id, action, time, person, hub…), read from the
   * database instead of the whole history, oldest first unless `newestFirst`. Respects item-type visibility.
   * Never ask for an unbounded time range without `limit`: the table grows by 5 lakh rows a day.
   */
  async events(q: EventPage): Promise<ItemEvent[]> {
    const f = this.scoped(q);
    if (this.backend.queryEvents) return (await this.backend.queryEvents(f)) as unknown as ItemEvent[];
    const { rows, typeOfItem } = await this.inMemory();
    return matchEvents(rows, f, typeOfItem) as unknown as ItemEvent[];
  }

  /** How many events match, per group (e.g. by IST day and action). Counted in the database. */
  async countEvents(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]> {
    const g = this.scoped(f);
    if (this.backend.countEvents) return this.backend.countEvents(g, by);
    const { rows, typeOfItem } = await this.inMemory();
    return countRows(rows, g, by, typeOfItem);
  }

  /** How many events match in total. */
  async countAll(f: EventFilter): Promise<number> {
    return (await this.countEvents(f, []))[0]?.n ?? 0;
  }

  /**
   * Each item's newest (or, with `first`, oldest) matching event, by insertion order ("seq") or by time,
   * keyed by item_id. One indexed lookup per item, never the whole history.
   */
  async latestPerItem(f: EventFilter, opts: LatestOptions): Promise<Map<string, ItemEvent>> {
    const g = this.scoped(f);
    let rows: Row[];
    if (this.backend.latestPerItem) rows = await this.backend.latestPerItem(g, opts);
    else {
      const { rows: all, typeOfItem } = await this.inMemory();
      rows = latestRows(all, g, opts, typeOfItem);
    }
    return new Map(rows.map((r) => [r.item_id, r as unknown as ItemEvent]));
  }

  /** FO check-outs per item matching `f`, with how long each lasted (see FoUseStats). `now`: IST timestamp. */
  async foUse(f: EventFilter, now: string): Promise<FoUseStats[]> {
    const g = this.scoped(f);
    if (this.backend.foUse) return this.backend.foUse(g, now);
    const { rows, typeOfItem } = await this.inMemory();
    return foUseRows(rows, g, now, typeOfItem);
  }

  /** One page of receipts (one per batch), with the filter choices; respects item-type visibility. */
  async receipts(q: ReceiptQuery): Promise<ReceiptPage> {
    const types = this.types;
    const g: ReceiptQuery = types ? { ...q, itemTypes: q.itemTypes ? q.itemTypes.filter((t) => types.has(t)) : [...types] } : q;
    if (this.backend.receipts) return this.backend.receipts(g);
    const { rows, typeOfItem } = await this.inMemory();
    return receiptRows(rows, g, typeOfItem);
  }

  /** The rig FO / IFO leaderboard over these rigs' whole history (rig-metrics fieldLeaderboard). */
  async fieldBoard(rigs: Item[]): Promise<FieldBoardRow[]> {
    const ids = rigs.filter((i) => i.item_type === "rig").map((i) => i.item_id);
    if (this.backend.fieldBoard) return this.backend.fieldBoard(ids);
    const [{ rows }, checks] = await Promise.all([this.inMemory(), this.readOptional("qc_checks")]);
    return fieldLeaderboard(rigs, rows as unknown as ItemEvent[], checks as unknown as TabRows["qc_checks"][]);
  }

  async getHistory(itemId: string) {
    const events = await this.events({ itemIds: [itemId] });

    return events.sort(
      (a, b) =>
        eventTime(a) -
        eventTime(b)
    );
  }

  // Reuse the atomic checkout writer (including view-only checks, cache eviction
  // and all movement summaries). Expected values are not tracker columns.
  async commitQcReturn(events: ItemEvent[], items: Item[], reopened: TabRows["qc_tracker"], original: TabRows["qc_tracker"]) {
    const ids = new Set(original.rig_ids.split(";"));
    const outstanding = original.rig_ids.split(";").filter(id => !items.some(item => item.item_id === id));
    if (!original.issue_batch || !items.length || items.length + outstanding.length !== ids.size ||
        reopened.rig_ids !== outstanding.join(";") || reopened.issue_batch !== (outstanding.length ? original.issue_batch : "") ||
        events.length !== items.length ||
        !items.every((item,i) => ids.delete(item.item_id) && item.status === items[0].status &&
          events[i].status_after === item.status &&
          ((item.status === "with_qc" && !!item.current_holder && item.current_holder === events[i].to_id) ||
           (item.status === "in_stock" && item.current_holder === "")) &&
          events[i].item_id === item.item_id && events[i].action === "receive" && events[i].event_id === item.last_event_id)) {
      throw new Error("Return does not match the issued rigs.");
    }
    if (!this.backend.commitQcIssue) throw new Error("Storage does not support atomic QC return.");
    await this.backend.commitQcIssue(events, items, {...reopened, returnBatch:original.issue_batch,
      returnBatches:JSON.stringify(Object.fromEntries(issuedBatches(original))), returnLog:original.release_log || "",
      returnRigs:original.rig_ids, returnIssuedAt:original.issued_at});
  }

  /**
   * Save events first, then the derived item records.
   */
  async commitLabelBatch(events:ItemEvent[], items:Item[], labels:string, checks:string, expected:string) {
    if (!this.backend.commitQcIssue || !events.length || items.length !== events.length) throw Error('Invalid label checkout');
    await this.backend.commitQcIssue(events,items,{labels,checks,expected});
  }

  async commitBatch(
    events: ItemEvent[],
    items: Item[],
    issue?: TabRows["qc_tracker"],
  ) {
    if (issue) {
      if (!issue.booking_id || !issue.issued_at || !issue.issue_batch || !items.length ||
          !events.some(e => e.action === "check_out" && e.batch_id === issue.issue_batch)) {
        throw new Error("QC issue requires a booking and its checkout batch.");
      }
      if (!this.backend.commitQcIssue) throw new Error("Storage does not support atomic QC checkout.");
      return this.backend.commitQcIssue(events, items, issue);
    }
    // One after the other: the database's event totals are split by item type, and an item added in this
    // batch must not be written at the same moment as its first events (see PostgresBackend.itemWrite).
    await this.backend.append("events", events);
    await this.backend.upsert("items", items);
  }

  async checkConsistency(): Promise<Inconsistency[]> {
    const items = await this.list("items");
    return findInconsistencies(items, await this.latestPerItem({}, { by: "seq" }));
  }

    /**
   * Record a permanent deletion in the "deletions" tab.
   * Creates the tab the first time it is needed.
   */
  async logDeletion(row: TabRows["deletions"]) {
    try {
      await this.backend.append("deletions", [row]);
    } catch {
      await this.backend.ensureTabs();
      await this.backend.append("deletions", [row]);
    }
  }

  /**
   * Record an admin edit to a past receipt in the "receipt_edits" tab.
   * Creates the tab the first time it is needed.
   */
  async logReceiptEdit(row: TabRows["receipt_edits"]) {
    try {
      await this.backend.append("receipt_edits", [row]);
    } catch {
      await this.backend.ensureTabs();
      await this.backend.append("receipt_edits", [row]);
    }
  }

  /**
   * Permanent deletion.
   * The calling server action must enforce Admin authorization.
   */
  async deleteItemAndHistory(
    itemId: string
  ): Promise<DeleteItemResult> {
    const id = itemId.trim();

    if (!id) {
      throw new Error("An item ID is required.");
    }

    if (!this.backend.deleteItemAndHistory) {
      throw new Error(
        "Permanent deletion is not supported by the active storage backend."
      );
    }

    return this.backend.deleteItemAndHistory(id);
  }
}