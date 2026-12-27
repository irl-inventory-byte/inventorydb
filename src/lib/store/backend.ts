import type { Row, TabName } from "../schema";

/**
 * A targeted read of the events table, so a page fetches only the history it shows instead of all of it.
 * Every field that is set narrows the result (AND); within a list, any value matches (OR). Times are
 * compared against occurred_at; pass IST timestamps (istTimestamp) — stored times are all that format.
 * Results are oldest first (insertion order).
 */
export interface EventQuery {
  itemIds?: string[];
  batchIds?: string[];
  eventIds?: string[];
  actions?: string[];
  /** occurred_at >= since */
  since?: string;
  /** occurred_at < until */
  until?: string;
}

/**
 * A wider filter for counting and per-item lookups. Every set field narrows the result (AND); within a
 * list any value matches (OR). An empty list matches nothing.
 */
export interface EventFilter extends EventQuery {
  /** status_after in */
  statuses?: string[];
  /** action not in */
  notActions?: string[];
  /** The item's type (blank / unknown types count as "sd_card"), via the items table. */
  itemTypes?: string[];
  /** from_id or to_id in */
  people?: string[];
  /** a second from_id-or-to_id list, which must also match (e.g. a person filter plus a role filter) */
  alsoPeople?: string[];
  fromIds?: string[];
  toIds?: string[];
  /** hub in */
  hubs?: string[];
  /** hub or from_hub in */
  anyHubs?: string[];
  /** recorded_by in, ignoring letter case (pass lower-case values) */
  recordedBy?: string[];
}

/** A page of matching events: newest or oldest first, by insertion order. */
export interface EventPage extends EventFilter {
  limit?: number;
  offset?: number;
  newestFirst?: boolean;
  /** Order by occurred_at (ties in insertion order) instead of insertion order. */
  byTime?: boolean;
  /** Order by recorded_at (ties in insertion order). */
  byRecorded?: boolean;
}

/** What countEvents can group by. day = IST date (YYYY-MM-DD), hour = IST hour "0"…"23". */
export const COUNT_DIMS = [
  "day",
  "hour",
  "action",
  "status_after",
  "from_id",
  "to_id",
  "from_person",
  "to_person",
  "hub",
  "from_hub",
  "item_id",
  "item_type",
] as const;
export type CountDim = (typeof COUNT_DIMS)[number];
export type EventCount = Record<CountDim, string> & { n: number };

/** latestPerItem: the newest (or oldest) matching event of each item, by insertion order or by time. */
export interface LatestOptions {
  by: "seq" | "time";
  first?: boolean;
  /** Only these items; default every item with a matching event. */
  itemIds?: string[];
}

/** FO check-outs (status after: with FO) of one item in a range, after the filter. */
export interface FoUseStats {
  item_id: string;
  uses: number;
  /** total ms until the item next moved (a non-correct event), or until `now` when it has not moved since */
  ms: number;
  /** different FOs (to_id, or to_person when blank) */
  fos: number;
}

/** Per FO / IFO: the rig field leaderboard numbers (see rig-metrics fieldLeaderboard for the rules). */
export interface FieldBoardRow {
  person_id: string;
  checkouts: number;
  returned: number;
  qcPass: number;
  qcFail: number;
  awaitingQc: number;
}

/**
 * Receipts: one per batch, described by the batch's first visible event (its "head"). Every set field
 * narrows the result; lists match any value; an empty list matches nothing.
 */
export interface ReceiptQuery {
  /** Only events of these item types count (the login's visibility). */
  itemTypes?: string[];
  /** head action in */
  actions?: string[];
  /** head occurred_at >= since / < until */
  since?: string;
  until?: string;
  /** head hub or from_hub in */
  anyHubs?: string[];
  /** head from_id or to_id in */
  people?: string[];
  /** head from_person or to_person (trimmed) equals one of these */
  names?: string[];
  batchIds?: string[];
  notBatchIds?: string[];
  /** lower-case text found in the batch id, either name, recorded_by, the note or any item id of the batch */
  text?: string;
  /** Which receipts the filter choices (groups) come from: only batchIds / notBatchIds apply. */
  pool: { batchIds?: string[]; notBatchIds?: string[] };
  limit: number;
  offset: number;
}

export interface ReceiptPage {
  /** receipts matching the query */
  total: number;
  /** the heads of the requested page, newest first (occurred_at, then insertion order), with each batch's item count */
  rows: { head: Row; items: number }[];
  /** distinct (action, from_hub, hub, from_id, to_id, from_person, to_person) over the pool's heads */
  groups: Row[];
}

/** Where an inline (legacy) attachment body is served from: `${LEGACY_ATTACHMENT_URL}<attachment_id>?part=photo|pdf`. */
export const LEGACY_ATTACHMENT_URL = "/api/lost-attachment/";

export interface DeleteItemResult {
  deletedItems: number;
  deletedEvents: number;
}

// Operations implemented by each storage backend.
export interface TableBackend {
  /** Create missing tabs and write/extend header rows. */
  ensureTabs(): Promise<void>;

  /** Read all records in a tab. */
  readAll(tab: TabName): Promise<Row[]>;
  /** Strict, uncached check before attempting a QC receipt email. */
  hasAcknowledgment?(batchId: string): Promise<boolean>;

  /** Dashboard only: normal visible items plus a single number, never hidden item details. */
  itemsWithHiddenDemoCount?(): Promise<{ visible: Row[]; hidden: number }>;

  /**
   * Optional: a cheap change counter per table (any insert, update or delete moves it). A kept copy whose
   * table's counter has not moved since it was read is still current, so it need not be downloaded again.
   */
  changeMarks?(): Promise<Map<string, string>>;

  /** All three changes or none. Never fall back to separate writes for a booking. */
  commitQcIssue?(events: Row[], items: Row[], issue: Row): Promise<void>;

  /** Append records to the end of a tab. */
  append(tab: TabName, rows: Row[]): Promise<void>;

  /** Update existing records and append new records. */
  upsert(tab: TabName, rows: Row[]): Promise<void>;

  /**
   * Fetch only the given events, by event_id, instead of the whole table. Lets pages that only need
   * a handful of specific events (e.g. the one each item last changed by, via item.last_event_id) avoid
   * downloading the full events history. Optional: a backend that doesn't implement this falls back to
   * filtering readAll("events").
   */
  getEventsByIds?(ids: string[]): Promise<Row[]>;

  /**
   * The lost_attachments rows of these items only, oldest first. A photo / pdf still stored inline (a
   * "data:" URL from before report_files) comes back as a LEGACY_ATTACHMENT_URL link instead of its body,
   * so a list never downloads file bodies. Optional: without it, readAll("lost_attachments") is filtered.
   */
  lostAttachments?(itemIds: string[]): Promise<Row[]>;

  /** One inline (legacy "data:" URL) photo or pdf body of a lost_attachments row, with its item, or undefined. */
  lostAttachmentBody?(attachmentId: string, part: "photo" | "pdf"): Promise<{ item_id: string; body: string } | undefined>;

  /** Only the events matching the query (see EventPage). Optional: without it, readAll("events") is filtered. */
  queryEvents?(q: EventPage): Promise<Row[]>;

  /** Matching events counted per group (see CountDim). Optional, like queryEvents. */
  countEvents?(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]>;

  /** The newest (or oldest) matching event of each item. Optional, like queryEvents. */
  latestPerItem?(f: EventFilter, opts: LatestOptions): Promise<Row[]>;

  /** FO check-outs per item (see FoUseStats); `now` is an IST timestamp. Optional, like queryEvents. */
  foUse?(f: EventFilter, now: string): Promise<FoUseStats[]>;

  /** The rig field leaderboard over these rigs' whole history. Optional, like queryEvents. */
  fieldBoard?(rigIds: string[]): Promise<FieldBoardRow[]>;

  /** One page of receipts (see ReceiptQuery). Optional, like queryEvents. */
  receipts?(q: ReceiptQuery): Promise<ReceiptPage>;

  /**
   * Delete one row from a tab by its key column (the tab's first column — e.g. note_id for delay_notes).
   * Optional: only implemented for backends/tabs that need row-level deletion from the app itself (as
   * opposed to editing the table directly in Supabase).
   */
  deleteRow?(tab: TabName, id: string): Promise<void>;

  /**
   * Permanently remove one item and its associated events.
   * Optional because not every backend implements deletion.
   */
  deleteItemAndHistory?(
    itemId: string
  ): Promise<DeleteItemResult>;

  /**
   * Forget any cached copy of a tab, so the next read goes to the real backend instead of reusing a
   * copy read moments ago. Only meaningful for a caching wrapper (CachedBackend) — plain backends don't
   * implement it, since every one of their reads already goes to the real source.
   *
   * Why this exists: CachedBackend's cache lives in this server process's own memory. On a host that
   * runs more than one instance of the app at once (e.g. Vercel under concurrent load), a write made on
   * one instance does not clear the cache on any OTHER instance — so a page loaded moments later on a
   * different instance can still read a copy of "items" from just before that write, and an item added
   * seconds ago can look like it doesn't exist yet. Call this right before a read where that would be
   * actively harmful (the delete-confirmation page, and the delete action's own pre-delete lookup) — not
   * everywhere, since the whole point of the cache is to avoid re-reading tabs on every page.
   */
  invalidate?(tab: TabName): void;
}