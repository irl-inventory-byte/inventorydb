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
import { bumpDataVersion } from "./version";

/**
 * Wraps a backend (Google Sheets) so the same tab is not downloaded again and again.
 *
 * One page or one send used to read the same tab many times (the items tab up to 5 times), and every
 * read counts against Google's per-minute limit. Now:
 *   - reads that happen at the same time share ONE download;
 *   - a tab read in the last few seconds is reused (TTL_MS);
 *   - any write to a tab clears that tab's copy, so the next read is fresh.
 * Each caller gets its own copy of the rows, so nobody can change another caller's data.
 *
 * Older than TTL_MS, a kept copy is still returned AT ONCE and a fresh copy is fetched in the background
 * ("stale while revalidate"). Supabase is far away (~0.3 s per request) and some tables need many requests,
 * so waiting for that download made the first click after a quiet spell take 5–15 s. Only a copy older than
 * MAX_STALE_MS (or a tab never read, or cleared by a write / invalidate) makes the caller wait.
 * keepWarm() refreshes kept tabs on a timer, so even after a quiet hour the copies are at most a minute old.
 */
const TTL_MS = 15_000; // a copy younger than this is used as is; older ones are refreshed in the background
const MAX_STALE_MS = 10 * 60_000; // older than this (e.g. the warm-up timer failed): wait for a fresh copy
// With change counters (Replit's database): a copy whose table hasn't changed is kept without downloading
// it again, but is still downloaded in full at least this often, in case a counter was missed.
const FULL_READ_MS = 5 * 60_000;
const MARKS_MS = 3_000; // one counter query is shared by every check within this time

export class CachedBackend implements TableBackend {
  // at: when the copy was last known current; fullAt: when it was last downloaded; mark: the table's change
  // counter read just before that download ("" when unknown).
  private cache = new Map<TabName, { at: number; fullAt: number; mark: string; rows: Row[] }>();
  private marks: { at: number; p: Promise<Map<string, string>> } | null = null;
  private inFlight = new Map<TabName, Promise<Row[]>>();

  constructor(private inner: TableBackend) {
    if (inner.deleteItemAndHistory) {
      this.deleteItemAndHistory = async (itemId: string): Promise<DeleteItemResult> => {
        try {
          return await inner.deleteItemAndHistory!(itemId);
        } finally {
          this.clear("items", "events", "lost_notes", "lost_attachments");
        }
      };
    }
    // Pass straight through: it's already a small, targeted fetch, so there's nothing here worth
    // caching, and the whole point is to skip the full "events" tab entirely.
    if (inner.queryEvents) this.queryEvents = (q) => inner.queryEvents!(q);
    if (inner.countEvents) this.countEvents = (f, by) => inner.countEvents!(f, by);
    if (inner.latestPerItem) this.latestPerItem = (f, opts) => inner.latestPerItem!(f, opts);
    if (inner.foUse) this.foUse = (f, now) => inner.foUse!(f, now);
    if (inner.fieldBoard) this.fieldBoard = (ids) => inner.fieldBoard!(ids);
    if (inner.receipts) this.receipts = (q) => inner.receipts!(q);
    // Not kept either: attachment lists are read for the items on screen only, and never hold file bodies.
    if (inner.lostAttachments) this.lostAttachments = (ids) => inner.lostAttachments!(ids);
    if (inner.lostAttachmentBody) this.lostAttachmentBody = (id, part) => inner.lostAttachmentBody!(id, part);
    if (inner.getEventsByIds) {
      this.getEventsByIds = (ids: string[]) => inner.getEventsByIds!(ids);
    }
    if (inner.deleteRow) {
      this.deleteRow = async (tab: TabName, id: string) => {
        try {
          await inner.deleteRow!(tab, id);
        } finally {
          // So a page shown right after deleting doesn't still read the cached (undeleted) copy.
          this.clear(tab);
        }
      };
    }
  }

  deleteItemAndHistory?: (itemId: string) => Promise<DeleteItemResult>;
  getEventsByIds?: (ids: string[]) => Promise<Row[]>;
  queryEvents?: (q: EventPage) => Promise<Row[]>;
  countEvents?: (f: EventFilter, by: readonly CountDim[]) => Promise<EventCount[]>;
  latestPerItem?: (f: EventFilter, opts: LatestOptions) => Promise<Row[]>;
  foUse?: (f: EventFilter, now: string) => Promise<FoUseStats[]>;
  fieldBoard?: (rigIds: string[]) => Promise<FieldBoardRow[]>;
  receipts?: (q: ReceiptQuery) => Promise<ReceiptPage>;
  lostAttachments?: (itemIds: string[]) => Promise<Row[]>;
  lostAttachmentBody?: (attachmentId: string, part: "photo" | "pdf") => Promise<{ item_id: string; body: string } | undefined>;
  deleteRow?: (tab: TabName, id: string) => Promise<void>;

  private clear(...tabs: TabName[]) {
    bumpDataVersion();
    for (const t of tabs) {
      this.cache.delete(t);
      this.inFlight.delete(t);
    }
  }

  /** Drop every kept table (after switching databases). */
  clearAll() {
    bumpDataVersion();
    this.cache.clear();
    this.inFlight.clear();
  }

  /** Public version of clear(), for callers that need to force a fresh read (see backend.ts). */
  invalidate(tab: TabName) {
    this.clear(tab);
  }

  private copy(rows: Row[], tab?: TabName): Row[] {
    // Events are shared row objects (see SupabaseBackend.readAll): only the array is copied.
    if (tab === "events") return rows.slice();
    return rows.map((r) => ({ ...r }));
  }

  async ensureTabs() {
    try {
      await this.inner.ensureTabs();
    } finally {
      this.cache.clear();
      this.inFlight.clear();
    }
  }

  async hasAcknowledgment(batchId: string): Promise<boolean> {
    if (this.inner.hasAcknowledgment) return this.inner.hasAcknowledgment(batchId);
    return (await this.inner.readAll("acknowledgments")).some(row => row.batch_id === batchId);
  }

  async readAll(tab: TabName): Promise<Row[]> {
    // The events table is never kept: at 5 lakh rows a day a copy would fill the memory. Pages use the
    // targeted event reads above instead (a backend without them reads it whole, uncached).
    if (tab === "events") return this.inner.readAll(tab);
    const hit = this.cache.get(tab);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < TTL_MS) return this.copy(hit.rows, tab);
    if (hit && age < MAX_STALE_MS) {
      this.refreshInBackground(tab);
      return this.copy(hit.rows, tab);
    }
    return this.copy(await this.fetchTab(tab), tab);
  }

  /** Start a fresh download of a tab without waiting for it; a failure is logged and the old copy kept. */
  private refreshInBackground(tab: TabName) {
    if (this.inFlight.has(tab) || this.checking.has(tab)) return;
    const hit = this.cache.get(tab);
    if (!hit) return;
    // Full refreshes used to launch together every five minutes. Keep pool slots for
    // live page reads and writes. A cold/invalidated read never waits in this queue.
    this.checking.add(tab);
    this.refreshQueue.push(async () => {
      try {
        if (this.cache.get(tab) !== hit || this.inFlight.has(tab)) return;
        if (this.inner.changeMarks && hit.mark && Date.now() - hit.fullAt < FULL_READ_MS) {
          const now = (await this.currentMarks()).get(tab);
          if (this.cache.get(tab) !== hit || this.inFlight.has(tab)) return;
          if (now === hit.mark) {
            hit.at = Date.now();
            return;
          }
        }
        await this.fetchTab(tab);
      } catch (err) {
        console.error(`[cache] background refresh of ${tab} failed:`, err);
      } finally {
        this.checking.delete(tab);
      }
    });
    this.drainRefreshes();
  }
  private refreshQueue: Array<() => Promise<void>> = [];
  private refreshing = 0;
  private drainRefreshes() {
    while (this.refreshing < 2 && this.refreshQueue.length) {
      this.refreshing++;
      void this.refreshQueue.shift()!().finally(() => {
        this.refreshing--;
        this.drainRefreshes();
      });
    }
  }
  private checking = new Set<TabName>();

  /** The change counters, shared by every check within MARKS_MS; empty when the backend has none or fails. */
  private currentMarks(): Promise<Map<string, string>> {
    if (!this.inner.changeMarks) return Promise.resolve(new Map());
    if (this.marks && Date.now() - this.marks.at < MARKS_MS) return this.marks.p;
    const p = this.inner.changeMarks().catch((err) => {
      console.error("[cache] change check failed:", err);
      return new Map<string, string>();
    });
    this.marks = { at: Date.now(), p };
    return p;
  }

  /**
   * Refresh every kept tab that is older than TTL_MS, every `everyMs`, so a visitor after a quiet spell
   * still gets a recent copy at once. Safe to call more than once (only one timer runs).
   */
  keepWarm(everyMs = 60_000) {
    if (this.warmTimer) return;
    this.warmTimer = setInterval(() => {
      const now = Date.now();
      for (const [tab, hit] of this.cache) if (now - hit.at >= TTL_MS) this.refreshInBackground(tab);
    }, everyMs);
    this.warmTimer.unref?.();
  }
  private warmTimer: ReturnType<typeof setInterval> | null = null;

  /** Download a tab (sharing a download already running) and keep the result. */
  private fetchTab(tab: TabName): Promise<Row[]> {
    let pending = this.inFlight.get(tab);
    if (!pending) {
      // The counter is read BEFORE the download, so a change made during it shows as a newer counter later.
      // A fresh counter query (not the shared one), so it can't predate a write that just happened.
      const markP = this.inner.changeMarks
        ? this.inner.changeMarks().then((m) => m.get(tab) ?? "", () => "")
        : Promise.resolve("");
      pending = markP.then((mark) => this.inner.readAll(tab).then((rows) => ({ rows, mark }))).then(
        ({ rows, mark }) => {
          // Only keep it if no write cleared this read while it was running.
          if (this.inFlight.get(tab) === pending) {
            const now = Date.now();
            this.cache.set(tab, { at: now, fullAt: now, mark, rows });
            this.inFlight.delete(tab);
          }
          return rows;
        },
        (err) => {
          if (this.inFlight.get(tab) === pending) this.inFlight.delete(tab);
          throw err;
        },
      );
      this.inFlight.set(tab, pending);
    }
    return pending;
  }

  async commitQcIssue(events: Row[], items: Row[], issue: Row) {
    if (!this.inner.commitQcIssue) throw new Error("Storage does not support atomic QC checkout.");
    try {
      await this.inner.commitQcIssue(events, items, issue);
    } finally {
      // Also discard stale reads if the connection failed while awaiting COMMIT.
      if (issue.labels || issue.returnBatch) this.clear("items", "events", "qc_tracker", "qc_checks");
      else this.clear("items", "events", "qc_tracker");
    }
  }

  // Writes go to the backend first. On success the cached copy is updated in place (write-through), so the
  // page shown right after a send, receive or correction does not download the whole tab again. If the
  // write fails, the copy is dropped and the next read is fresh.
  async append(tab: TabName, rows: Row[]) {
    bumpDataVersion();
    try {
      await this.inner.append(tab, rows);
    } catch (err) {
      this.clear(tab);
      throw err;
    }
    bumpDataVersion(); // again after the write, so nothing computed during it is reused
    const hit = this.cache.get(tab);
    if (!hit) {
      this.clear(tab);
      return;
    }
    // A download running now may or may not include this write: drop its result and keep the updated copy.
    this.inFlight.delete(tab);
    hit.rows.push(...this.copy(rows));
  }

  async upsert(tab: TabName, rows: Row[]) {
    bumpDataVersion();
    try {
      await this.inner.upsert(tab, rows);
    } catch (err) {
      this.clear(tab);
      throw err;
    }
    bumpDataVersion(); // again after the write, so nothing computed during it is reused
    const hit = this.cache.get(tab);
    if (!hit) {
      this.clear(tab);
      return;
    }
    // A download running now may or may not include this write: drop its result and keep the updated copy.
    this.inFlight.delete(tab);
    // Same rule as the backend: a row with a known key (first column) replaces it, others are added.
    const key = TABS[tab][0];
    const at = new Map(hit.rows.map((r, i) => [r[key], i]));
    for (const r of rows) {
      const i = at.get(r[key]);
      if (i === undefined) {
        at.set(r[key], hit.rows.length);
        hit.rows.push({ ...r });
      } else {
        hit.rows[i] = { ...hit.rows[i], ...r };
      }
    }
  }
}