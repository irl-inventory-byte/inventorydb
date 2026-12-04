import {
  findInconsistencies,
  type Inconsistency,
} from "../consistency";
import type {
  Item,
  ItemEvent,
  Row,
  TabName,
  TabRows,
} from "../schema";
import type {
  DeleteItemResult,
  EventQuery,
  TableBackend,
} from "./backend";
import { matchEvents } from "./event-query";
import { matchScan, mobileAliases, scanIndex } from "../scan";
import { eventTime } from "../time";

// An item's type. Older rows without a type are SD cards. This was missing "power_bank" — every power
// bank item fell through to the "sd_card" case here, so a store narrowed to just {"power_bank"} (the
// Power Bank tab) filtered every power bank OUT (typeOf said "sd_card", which isn't in that set), while
// a store narrowed to just {"sd_card"} wrongly included every power bank IN. That's why a power bank
// could be added successfully (the write itself doesn't go through this function) but never appeared
// in the Power Bank tab's list afterward.
const typeOf = (item: Row) =>
  item.item_type === "rig" ? "rig" : item.item_type === "mobile" ? "mobile" : item.item_type === "power_bank" ? "power_bank" : "sd_card";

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
      tab === "delay_notes";
    const rows = optional
      ? await this.readOptional(tab)
      : await this.backend.readAll(tab);

    if (
      tab === "acknowledgments" ||
      tab === "settings" ||
      tab === "sd_card_durations" ||
      tab === "attention_notes" ||
      tab === "delay_notes" ||
      tab === "login_locations"
    )
      return rows as unknown as TabRows[T][];

    const types = this.types;
    if (!types) return rows as unknown as TabRows[T][];

    if (tab === "items") {
      return rows.filter((row) => types.has(typeOf(row))) as unknown as TabRows[T][];
    }

    if (tab === "events" || optional) {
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

    if (!this.backend.getEventsByIds) {
      const all = await this.list("events");
      const set = new Set(wanted);
      return all.filter((e) => set.has(e.event_id)) as unknown as ItemEvent[];
    }

    const rows = (await this.backend.getEventsByIds(wanted)) as unknown as ItemEvent[];
    const types = this.types;
    if (!types) return rows;

    // Same filter list("events") applies: keep only events of a currently-visible item.
    const visible = new Set(
      (await this.backend.readAll("items")).filter((item) => types.has(typeOf(item))).map((item) => item.item_id),
    );
    return rows.filter((e) => visible.has((e as unknown as Row).item_id));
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

  /**
   * Only the events matching the query (by item, batch, id, action and/or time), read from the database
   * instead of the whole history. Respects the same item-type visibility as list("events").
   */
  async events(q: EventQuery): Promise<ItemEvent[]> {
    const rows = this.backend.queryEvents
      ? await this.backend.queryEvents(q)
      : matchEvents(await this.backend.readAll("events"), q);
    const types = this.types;
    if (!types || !rows.length) return rows as unknown as ItemEvent[];
    const visible = new Set(
      (await this.backend.readAll("items")).filter((item) => types.has(typeOf(item))).map((item) => item.item_id),
    );
    return rows.filter((e) => visible.has(e.item_id)) as unknown as ItemEvent[];
  }

  async getHistory(itemId: string) {
    const events = await this.events({ itemIds: [itemId] });

    return events.sort(
      (a, b) =>
        eventTime(a) -
        eventTime(b)
    );
  }

  /**
   * Save events first, then the derived item records.
   */
  async commitBatch(
    events: ItemEvent[],
    items: Item[]
  ) {
    // Both writes at the same time (about half the waiting).
    await Promise.all([this.backend.append("events", events), this.backend.upsert("items", items)]);
  }

  async checkConsistency(): Promise<Inconsistency[]> {
    const [items, events] = await Promise.all([
      this.list("items"),
      this.list("events"),
    ]);

    return findInconsistencies(items, events);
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