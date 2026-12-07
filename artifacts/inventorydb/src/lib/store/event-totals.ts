import type { Pool, PoolClient } from "pg";
import { REBUILD_LOCKS } from "./rebuild-locks";

/**
 * Running totals of the events table, so pages can count movements without reading millions of rows.
 *
 * Two tables (db/schema.sql) hold how many events there are per IST hour and per combination of the columns
 * pages count by: `event_totals` with every countable column, and the much smaller `event_totals_hubs`
 * without the people columns (recorded_by is kept in lower case). The app keeps them up to date itself, in the same transaction as every write
 * to events (and to an item's type, which totals are also split by); there are no database triggers, since
 * Publish drops them.
 *
 * Coarser copies of them (COPIES) answer the counts pages run most without adding up every hour's rows: an
 * all-time copy of each (no hour), and per-day senders and receivers (event_totals_days_from / _to: day, action,
 * status, item type and one person; hourly rows barely shrink when added up by day, since each handover batch
 * has its own sender-receiver pair, but one person's rows do). Every change to an hourly table is made to its
 * copies in the same statement, by the same amounts, so each copy always equals the hourly rows added up.
 * Edits and deletes leave copy rows at n = 0; they are removed after each fill and every 6 hours (pruneZeroRows).
 * `copies_built` in the state row says the copies have been made equal to the hourly tables (on first use, after
 * each full rebuild, and again once a repair of the regular check has finished); until then counts add up the hourly rows.
 *
 * Correctness rule while a repair mends the copies: pages keep counting from the copies during the comparison (minutes
 * at millions of events, under page load), so they show the same numbers as before the check found them off. When
 * the differences fit in one held transaction (FIX_CHUNK, the usual case), they are written and the copies marked
 * usable in that one transaction, so pages never stop using the copies (they see the old numbers or the mended
 * ones, nothing in between). Only bigger differences (e.g. a first fill) are written in several transactions; counts
 * then add up the hourly rows (exact, ~5x slower) until the last one. Measured at ~15M events: dashboards ~0.55 s
 * during the comparison instead of ~2.5 s for its whole ~3.5 min; with saves always in flight, the old
 * copies-off write phase took ~9 s (dashboards ~2.5 s meanwhile), see scripts/LOAD-TEST.md.
 *
 * `event_totals_state` says whether the totals can be trusted: anything that writes events behind the app's
 * back (the Supabase copy in move.ts) bumps `gen`, and until a rebuild finishes for that gen, pages count the
 * events directly (correct, just slow). A rebuild goes one day of history at a time; each day briefly holds
 * saves (a few seconds at 5 lakh events a day) so no save is counted twice or missed.
 *
 * Locking: every save locks events and items (ROW EXCLUSIVE, see PostgresBackend.tx) before touching the
 * totals, and every recount from the events (rebuildPiece) locks them (SHARE) the same way, so they queue instead
 * of deadlocking. Differences found by a repair, a fill or a prune are applied without that lock (applyingDifferences:
 * they add to rows as saves do, under the rows' own locks). Recounts
 * (full rebuilds and the hourly repairs of checkRecent) also take one advisory lock, so only one recount runs
 * at a time across server processes: two overlapping recounts could otherwise add the same events twice.
 *
 * Self-checks: every 10 minutes the last two days (checkRecent), and once a day every copy over all of history
 * (checkCopies: the all-time copies and every day of the per-day ones, against the hourly tables), so a wrong
 * all-time or older per-day number is noticed and mended even when no recent hour was wrong.
 */

type Db = Pool | PoolClient;

/** An item's type as the app sees it (blank / unknown types are SD cards), for items aliased `a`. */
export const typeSql = (a: string) =>
  `(case when ${a}.item_type in ('rig', 'mobile', 'power_bank') then ${a}.item_type else 'sd_card' end)`;

/** The same as typeSql, for an item row in the app. */
export const itemTypeOf = (t: string) => (t === "rig" || t === "mobile" || t === "power_bank" ? t : "sd_card");

/** The columns totals are kept by, besides the hour. */
export const TOTAL_COLS = [
  "action",
  "status_after",
  "hub",
  "from_hub",
  "from_id",
  "from_person",
  "to_id",
  "to_person",
  "item_type",
  "recorded_by",
] as const;
export type TotalCol = (typeof TOTAL_COLS)[number];

/** Smallest first: a count uses the first table that has every column it needs. `all`: its all-time copy. */
export const TOTAL_TABLES: { table: string; all: string; cols: readonly TotalCol[] }[] = [
  { table: "event_totals_hubs", all: "event_totals_hubs_all", cols: ["action", "status_after", "hub", "from_hub", "item_type"] },
  { table: "event_totals", all: "event_totals_all", cols: TOTAL_COLS },
];

/** Per-day copies (column `day`, YYYY-MM-DD) of some of event_totals' columns: a count over whole days uses one. */
export const DAY_TABLES: { table: string; cols: readonly TotalCol[] }[] = [
  { table: "event_totals_days_from", cols: ["action", "status_after", "item_type", "from_id", "from_person"] },
  { table: "event_totals_days_to", cols: ["action", "status_after", "item_type", "to_id", "to_person"] },
];

/** Every copy of an hourly table (`source`): all-time ones, then per-day ones. */
const COPIES: { source: string; table: string; day: boolean; cols: readonly TotalCol[] }[] = [
  ...TOTAL_TABLES.map((t) => ({ source: t.table, table: t.all, day: false, cols: t.cols })),
  ...DAY_TABLES.map((t) => ({ source: "event_totals", table: t.table, day: true, cols: t.cols })),
];

/** `n` of the rows of `source` (with hour and the copy's columns), added up into the copy's groups. */
const copySelect = (c: (typeof COPIES)[number], source: string, n: string) => {
  const sel = [...(c.day ? ["substr(hour, 1, 10)"] : []), ...c.cols];
  const pos = sel.map((_, i) => i + 1).join(", ");
  return `select ${sel.join(", ")}, sum(${n}) from ${source} group by ${pos}`;
};
const copyList = (c: (typeof COPIES)[number]) => [...(c.day ? ["day"] : []), ...c.cols].join(", ");

/** A statement that adds `n` of the rows of `source` (hour, the copy's columns, n) to copy `c`. */
const addToCopy = (c: (typeof COPIES)[number], source: string, n = "n", skipZero = false) => {
  const list = copyList(c);
  const pos = list.split(", ").map((_, i) => i + 1).join(", ");
  return `insert into ${c.table} as t (${list}, n)
      ${copySelect(c, source, n)}${skipZero ? ` having sum(${n}) <> 0` : ""} order by ${pos}
      on conflict (${list}) do update set n = t.n + excluded.n`;
};

/** A total's value for an event `e` joined to its item `i` (left join: a missing item has type ''). */
const SOURCE: Record<TotalCol, string> = {
  action: "e.action",
  status_after: "e.status_after",
  hub: "e.hub",
  from_hub: "e.from_hub",
  from_id: "e.from_id",
  from_person: "e.from_person",
  to_id: "e.to_id",
  to_person: "e.to_person",
  item_type: `(case when i.item_id is null then '' else ${typeSql("i")} end)`,
  // lower case: logins are matched ignoring case (EventFilter.recordedBy)
  recorded_by: "lower(e.recorded_by)",
};

/** The hour bucket of an occurred_at value: YYYY-MM-DDTHH (all stored times are IST, +05:30). */
const HOUR_SQL = "substr(e.occurred_at, 1, 13)";

/**
 * Adds (sign 1) or takes away (sign -1) the events matching `cond` (SQL on events `e`, with `params`) to or
 * from both totals tables and their copies. Call it inside the transaction that writes those events: after inserting them,
 * or before deleting them; around an update, take away before and add after.
 */
export async function applyTotals(db: Db, cond: string, params: unknown[], sign: 1 | -1): Promise<void> {
  const fine = TOTAL_COLS.map((c) => `${SOURCE[c]} as ${c}`).join(", ");
  const groupAll = TOTAL_COLS.map((_, i) => i + 2).join(", ");
  const statements = [
    ...TOTAL_TABLES.map(({ table, cols }) => {
      const list = ["hour", ...cols].join(", ");
      return `${table} as (
      insert into ${table} as t (${list}, n)
      select ${list}, sum(n) from agg group by ${list} order by ${list}
      on conflict (${list}) do update set n = t.n + excluded.n
      returning 1)`;
    }),
    ...COPIES.map((c) => `${c.table} as (
      ${addToCopy(c, "agg")}
      returning 1)`),
  ];
  await db.query(
    `with agg as (
       select ${HOUR_SQL} as hour, ${fine}, ${sign} * count(*)::int as n
       from events e left join items i on i.item_id = e.item_id
       where ${cond}
       group by 1, ${groupAll}
     ),
     ${statements.join(",\n     ")}
     select 1`,
    params,
  );
}

/** What some events add to the totals (read with totalsOf before a change): one row per hour and columns. */
export type TotalsRows = Record<"hour" | TotalCol | "n", string | number>[];

/**
 * What the events matching `cond` (SQL on events `e`, with `params`) add to the totals now. Read-only (no row
 * of a totals table is touched), so a save reads it before changing or deleting the events and applies the
 * difference at the very end with applyTotalsChange: the shared totals rows (all-time and per-day copies,
 * which every save of a busy hour updates) are then held only for the last moments of the transaction.
 */
export async function totalsOf(db: Db, cond: string, params: unknown[]): Promise<TotalsRows> {
  const fine = TOTAL_COLS.map((c) => `${SOURCE[c]} as ${c}`).join(", ");
  const groupAll = TOTAL_COLS.map((_, i) => i + 2).join(", ");
  const res = await db.query(
    `select ${HOUR_SQL} as hour, ${fine}, count(*)::int as n
     from events e left join items i on i.item_id = e.item_id
     where ${cond}
     group by 1, ${groupAll}`,
    params,
  );
  return res.rows;
}

/**
 * The totals go from `before` (totalsOf, read before the change) to what the events matching `cond` add now:
 * only the difference is written, so an edit that changed no counted column (a note, say) touches no totals
 * row at all. Call it last in the transaction (after the per-item and per-batch work), see totalsOf.
 */
export async function applyTotalsChange(db: Db, before: TotalsRows, cond: string, params: unknown[]): Promise<void> {
  const fine = TOTAL_COLS.map((c) => `${SOURCE[c]} as ${c}`).join(", ");
  const list = ["hour", ...TOTAL_COLS].join(", ");
  const groupAll = TOTAL_COLS.map((_, i) => i + 2).join(", ");
  const oldParam = `$${params.length + 1}`;
  const statements = [
    ...TOTAL_TABLES.map(({ table, cols }) => {
      const l = ["hour", ...cols].join(", ");
      return `${table} as (
      insert into ${table} as t (${l}, n)
      select ${l}, sum(n) from agg group by ${l} having sum(n) <> 0 order by ${l}
      on conflict (${l}) do update set n = t.n + excluded.n
      returning 1)`;
    }),
    // A coarser copy's group adds up to 0 when the change only moved events between finer groups in it (an
    // edit of the hub, say, for the per-person copies): such rows are left alone, not locked for an "n + 0".
    ...COPIES.map((c) => `${c.table} as (
      ${addToCopy(c, "agg", "n", true)}
      returning 1)`),
  ];
  await db.query(
    `with agg as materialized (
       select ${list}, sum(n)::int as n from (
         select ${list}, -n as n
         from jsonb_to_recordset(${oldParam}::jsonb) as x(hour text, ${TOTAL_COLS.map((c) => `${c} text`).join(", ")}, n int)
         union all
         select ${HOUR_SQL} as hour, ${fine}, count(*)::int as n
         from events e left join items i on i.item_id = e.item_id
         where ${cond}
         group by 1, ${groupAll}
       ) d
       group by ${list}
       having sum(n) <> 0
     ),
     ${statements.join(",\n     ")}
     select 1`,
    [...params, JSON.stringify(before)],
  );
}

/** Times as the app stores them: YYYY-MM-DDTHH:MM:SS+05:30. */
const IST_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}):(\d{2}):(\d{2})\+05:30$/;
export const hourStart = (hour: string) => `${hour}:00:00+05:30`;
const IST_MS = 5.5 * 3600_000;
const addHours = (hour: string, n: number) =>
  new Date(Date.parse(hourStart(hour)) + n * 3600_000 + IST_MS).toISOString().slice(0, 13);

/**
 * The whole hours inside [since, until): `from` is the first hour starting at or after `since`, `to` the hour
 * `until` falls in. Null when a time is not in the stored format (then counting falls back to the events).
 */
export function wholeHours(since?: string, until?: string): { from?: string; to?: string } | null {
  let from: string | undefined;
  let to: string | undefined;
  if (since !== undefined) {
    const m = IST_RE.exec(since);
    if (!m) return null;
    from = m[2] === "00" && m[3] === "00" ? m[1] : addHours(m[1], 1);
  }
  if (until !== undefined) {
    const m = IST_RE.exec(until);
    if (!m) return null;
    to = m[1];
  }
  return { from, to };
}

/** Which totals a count may use: the hourly tables (ready), and their copies too (copies). */
export interface TotalsUse {
  ready: boolean;
  copies: boolean;
}

export interface TotalsStatus {
  ready: boolean;
  /** the copies have been filled (see copies_built) */
  copiesBuilt: boolean;
  builtAt: string;
  /** a rebuild running in this server process */
  rebuilding: { startedAt: string; done: number; total: number } | null;
  lastError: string;
  lastRepair: string;
}

const LOCK_KEY = REBUILD_LOCKS.eventTotals; // one rebuild at a time, across server processes (rebuild-locks.ts)
const CHECK_EVERY_MS = 10 * 60_000;
/**
 * Rows read per piece when comparing a whole copy with its hourly table (copyTableDrift): the first page's
 * size, then halved or doubled within min..max to keep each piece at 50–200 ms. Measured at ~15M events
 * (2.6M hourly rows): a cold 20,000-row page of event_totals read ~1,500 disk pages in ~0.8 s; with this sizing
 * the pieces took ~90 ms (median), the whole comparison ~25–45 s plus pauses, the temp table ~250 MB.
 * Mutable only so tests can force tiny pages (page boundaries inside groups).
 */
export const COPY_PAGING = { first: 10_000, min: 1_000, max: 40_000 };
/** Rows of a copy read per piece when looking for its zero rows (pruneNow). */
const PRUNE_PAGE = 20_000;
/**
 * Most differing rows applied per transaction (fixRows, pruneNow): a few milliseconds each. Bigger differences are
 * split into chunks sized by time (chunkSizer). Mutable only so tests can force several chunks.
 */
export const FIX_CHUNK = { rows: 2_000 };
/**
 * Writing differences without holding saves (applyingDifferences): how long each try waits for a row a save is
 * writing (ms), the last value repeating. All below Postgres's deadlock_timeout (1 s), so when a try and a save wait
 * for each other, the try gives up first and the save is rarely the one rolled back. Tries go on for at most
 * APPLY_GIVE_UP_MS, then the error is shown (the next check tries again).
 */
const APPLY_LOCK_WAITS: readonly number[] = [50, 100, 200, 400];
const APPLY_GIVE_UP_MS = 120_000;
/**
 * How long a transaction that holds saves (holdingSaves) waits for the saves already writing, per try (ms); after
 * these it waits without limit. Saves arriving meanwhile queue behind the request, so this bounds their extra wait.
 */
const HOLD_LOCK_WAITS: readonly number[] = [25, 50, 100, 200];
/** Before each try, how long at most to wait (without queueing saves) for the saves already writing to finish. */
const SAVES_IN_FLIGHT_WAIT_MS = 30_000;
/** Lock modes a save (or another writer) holds on events / items that conflict with a hold's SHARE lock. */
const WRITE_MODES = ["RowExclusiveLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"];
/** The first check waits this long after the server starts, so it doesn't slow the first page loads. */
const FIRST_CHECK_AFTER_MS = 2 * 60_000;
/** The check of every copy over all of history (checkCopies): once a day, the first time 30 minutes after start. */
const COPIES_CHECK_EVERY_MS = 24 * 3600_000;
const FIRST_COPIES_CHECK_AFTER_MS = 30 * 60_000;
/** How often the copies' rows left at zero are removed (pruneZeroRows); the first time 5 minutes after start. */
const PRUNE_EVERY_MS = 6 * 3600_000;
const FIRST_PRUNE_AFTER_MS = 5 * 60_000;

/** Whether the totals are usable, rebuilding them, and a regular check of the last two days. */
export class EventTotals {
  private rebuildRun: Promise<void> | null = null;
  private fillRun: Promise<void> | null = null;
  private progress: TotalsStatus["rebuilding"] = null;
  private lastError = "";
  private lastRepair = "";
  private lastCheck = Date.now() - CHECK_EVERY_MS + FIRST_CHECK_AFTER_MS;
  private lastCopiesCheck = Date.now() - COPIES_CHECK_EVERY_MS + FIRST_COPIES_CHECK_AFTER_MS;
  /** The check running in this process (checkRecent or checkCopies): one at a time. */
  private checkRun: Promise<string[]> | null = null;
  private lastPrune = Date.now() - PRUNE_EVERY_MS + FIRST_PRUNE_AFTER_MS;
  private pruneRun: Promise<number> | null = null;
  /** An automatic rebuild that waited for another process's rebuild has nothing left to do. */
  private skipIfReady = true;
  /** Tests only: awaited after each rebuild piece (so a test can see the rebuilds overlap). */
  afterPiece: ((done: number, total: number) => Promise<void>) | null = null;
  /**
   * Tests only: awaited at these steps of a rebuild (also of a fill or prune on its own) ("copies chunk": after each chunk but the last of a fill of the copies; "prune chunk": after each chunk of zero rows removed), so a test can make one fail there.
   */
  atStep: ((step: string) => Promise<void>) | null = null;

  constructor(private pool: Pool) {}

  /** True when the totals match the events (no unbuilt change since the last rebuild). */
  async ready(): Promise<boolean> {
    const res = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from event_totals_state where id = 1");
    return res.rows[0]?.ok === true;
  }

  /**
   * Called before each count: when the totals are not ready, a rebuild starts in the background and ready is
   * false (count the events directly); when the copies are not filled yet, that starts in the
   * background and copies is false (add up the hourly rows). Every 10 minutes (the first time 2 minutes after
   * the server starts) the last two days are checked, in small paced pieces (checkRecent); once a day, all of
   * the copies (checkCopies); every 6 hours the copies' rows left at zero are removed (pruneZeroRows).
   */
  async usable(): Promise<TotalsUse> {
    let ok = false;
    let all = false;
    try {
      const res = await this.pool.query<{ ok: boolean; copies_built: boolean }>(
        "select gen = built_gen as ok, copies_built from event_totals_state where id = 1",
      );
      ok = res.rows[0]?.ok === true;
      all = res.rows[0]?.copies_built === true;
    } catch (err) {
      // e.g. the tables are not there yet (schema not applied): count the events directly.
      this.lastError = String(err instanceof Error ? err.message : err);
      return { ready: false, copies: false };
    }
    if (!ok) {
      void this.rebuild().catch(() => undefined);
      return { ready: false, copies: false };
    }
    if (!all && !this.rebuildRun) void this.fillCopies().catch(() => undefined);
    this.startDueCheck(all);
    if (all && Date.now() - this.lastPrune > PRUNE_EVERY_MS && !this.pruneRun && !this.rebuildRun) {
      this.lastPrune = Date.now();
      void this.pruneZeroRows().catch((err) => console.error("[event totals] removing zero rows failed:", err));
    }
    return { ready: true, copies: all };
  }

  /**
   * Start the check that is due at `now`, if no check runs in this process (called by usable). An overdue daily
   * check of the copies goes first: page loads more than 10 minutes apart would otherwise always start the
   * two-day check instead and never the daily one; the two-day check then runs on a later call.
   */
  startDueCheck(copiesBuilt: boolean, now = Date.now()): { kind: "copies" | "recent"; run: Promise<string[]> } | null {
    if (this.checkRun) return null;
    let started: { kind: "copies" | "recent"; run: Promise<string[]> } | null = null;
    if (copiesBuilt && now - this.lastCopiesCheck > COPIES_CHECK_EVERY_MS) {
      this.lastCopiesCheck = now;
      started = { kind: "copies", run: this.checkCopies() };
    } else if (now - this.lastCheck > CHECK_EVERY_MS) {
      this.lastCheck = now;
      started = { kind: "recent", run: this.checkRecent() };
    }
    started?.run.catch((err) => console.error(`[event totals] ${started.kind === "copies" ? "check of the copies" : "check"} failed:`, err));
    return started;
  }

  async status(): Promise<TotalsStatus> {
    let ready = false;
    let copiesBuilt = false;
    let builtAt = "";
    try {
      const res = await this.pool.query<{ ok: boolean; copies_built: boolean; built_at: string }>(
        "select gen = built_gen as ok, copies_built, built_at from event_totals_state where id = 1",
      );
      ready = res.rows[0]?.ok === true;
      copiesBuilt = res.rows[0]?.copies_built === true;
      builtAt = res.rows[0]?.built_at ?? "";
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
    }
    return { ready, copiesBuilt, builtAt, rebuilding: this.progress, lastError: this.lastError, lastRepair: this.lastRepair };
  }

  /** The totals no longer match (events were written without updating them): pages stop using them. */
  static async markStale(db: Db): Promise<void> {
    await db.query(
      `insert into event_totals_state (id, gen, built_gen) values (1, 2, 0)
       on conflict (id) do update set gen = event_totals_state.gen + 1`,
    );
  }

  /** Rebuild every total from the events, one day at a time. One at a time per process. */
  rebuild(opts: { force?: boolean } = {}): Promise<void> {
    if (opts.force) this.skipIfReady = false;
    if (!this.rebuildRun) {
      this.rebuildRun = this.rebuildNow().finally(() => {
        this.rebuildRun = null;
        this.progress = null;
      });
    }
    return this.rebuildRun;
  }

  /**
   * Run `fn` holding the recount lock (one recount at a time, across processes). With `wait` false, returns
   * false without running when another recount holds it.
   */
  private async withRecountLock(wait: boolean, fn: (lock: PoolClient) => Promise<void>): Promise<boolean> {
    const lock = await this.pool.connect();
    try {
      if (wait) await lock.query("select pg_advisory_lock($1)", [LOCK_KEY]);
      else {
        const got = await lock.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [LOCK_KEY]);
        if (!got.rows[0].ok) return false;
      }
      try {
        await fn(lock);
        return true;
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
      }
    } finally {
      lock.release();
    }
  }

  private async rebuildNow(): Promise<void> {
    try {
      // Waits for an hourly repair (seconds) to finish; if another process rebuilds, waits for it too and
      // then finds the totals ready (nothing to do).
      await this.withRecountLock(true, async (lock) => {
        const st = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from event_totals_state where id = 1");
        if (st.rows[0]?.ok && this.skipIfReady) return;
        await this.pool.query("insert into event_totals_state (id, gen, built_gen) values (1, 1, 0) on conflict (id) do nothing");
        const gen = Number((await this.pool.query<{ gen: number }>("select gen from event_totals_state where id = 1")).rows[0].gen);
        const range = await this.pool.query<{ lo: string | null; hi: string | null }>(
          "select min(occurred_at) as lo, max(occurred_at) as hi from events",
        );
        // Day boundaries from the first event's day to the day after the last one; text bounds, so even a time
        // in an odd format lands in exactly one piece (before the first day, a day, or after the last day).
        const bounds: string[] = [];
        const { lo, hi } = range.rows[0];
        const day = (s: string) => s.slice(0, 10);
        if (lo && hi && /^\d{4}-\d{2}-\d{2}$/.test(day(lo)) && /^\d{4}-\d{2}-\d{2}$/.test(day(hi))) {
          for (let d = day(lo); d <= day(hi); d = nextDay(d)) bounds.push(d);
          bounds.push(nextDay(day(hi)));
        }
        const pieces: [string | null, string | null][] = [];
        if (!bounds.length) pieces.push([null, null]);
        else {
          pieces.push([null, bounds[0]]);
          for (let i = 0; i + 1 < bounds.length; i++) pieces.push([bounds[i], bounds[i + 1]]);
          pieces.push([bounds[bounds.length - 1], null]);
        }
        const started = Date.now();
        this.progress = { startedAt: new Date().toISOString(), done: 0, total: pieces.length };
        console.log(`[event totals] rebuilding ${pieces.length} pieces`);
        for (const [from, to] of pieces) {
          await this.rebuildPiece(lock, from, to);
          this.progress.done++;
          if (this.afterPiece) await this.afterPiece(this.progress.done, pieces.length);
        }
        // The copies were kept equal to the hourly tables throughout; comparing them with the rebuilt hours
        // also mends any drift between the two.
        await this.fillCopiesNow(lock);
        const res = await this.pool.query(
          "update event_totals_state set built_gen = $1, built_at = $2 where id = 1 and gen = $1",
          [gen, new Date().toISOString()],
        );
        this.lastError = res.rowCount ? "" : "Events were changed outside the app during the rebuild; it will run again.";
        console.log(`[event totals] rebuilt in ${Math.round((Date.now() - started) / 1000)} s${res.rowCount ? "" : " (stale again)"}`);
        // After the totals are marked ready, so pages use them meanwhile; a failure here leaves the totals right.
        await this.pruneNow(lock).catch((err) => console.error("[event totals] removing zero rows failed:", err));
      });
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      console.error("[event totals] rebuild failed:", err);
      throw err;
    } finally {
      this.skipIfReady = true;
    }
  }

  /** Fill the copies from the hourly tables, in the background; one at a time per process. */
  fillCopies(): Promise<void> {
    if (!this.fillRun) {
      this.fillRun = this.withRecountLock(true, async (lock) => {
        const st = await this.pool.query<{ copies_built: boolean }>("select copies_built from event_totals_state where id = 1");
        if (st.rows[0]?.copies_built) return; // another process (or a rebuild) filled them meanwhile
        await this.fillCopiesNow(lock);
        await this.pruneNow(lock).catch((err) => console.error("[event totals] removing zero rows failed:", err));
      })
        .then(() => undefined)
        .catch((err) => {
          this.lastError = String(err instanceof Error ? err.message : err);
          console.error("[event totals] filling the totals' copies failed:", err);
          throw err;
        })
        .finally(() => {
          this.fillRun = null;
        });
    }
    return this.fillRun;
  }

  /**
   * Make every copy equal to its hourly rows added up, and mark the copies filled. Under the recount lock
   * (caller; `lock` is its connection). Nothing is refilled while saves wait: each copy is compared with its hourly
   * table without holding saves, in paced pieces of one snapshot (copyTableDrift: a save moves a copy and its
   * hourly table together, so the difference holds), and only the differing rows are applied, a chunk of rows per
   * short transaction that never holds saves (fixRows). Until then counts add up the hourly rows (copies_built false).
   */
  private async fillCopiesNow(lock: PoolClient): Promise<void> {
    const started = Date.now();
    const drift: Drift = [];
    for (const c of COPIES) drift.push(await this.copyTableDrift(lock, c));
    const differ = drift.reduce((sum, d) => sum + d.rows.length, 0);
    const longestHold = await this.fixRows(lock, drift, { copiesBuilt: true });
    console.log(
      `[event totals] copies filled in ${Math.round((Date.now() - started) / 100) / 10} s: ${differ} rows differed, longest write ${longestHold} ms (saves not held)`,
    );
  }

  /**
   * Remove the copies' rows left at n = 0 (edits and deletes take events off their groups but never remove the
   * rows; reads add rows up, so they only cost space and reading time). Skipped (0) when a recount runs anywhere;
   * one at a time per process. Returns the number of rows removed.
   */
  pruneZeroRows(): Promise<number> {
    if (!this.pruneRun) {
      let removed = 0;
      this.pruneRun = this.withRecountLock(false, async (lock) => {
        removed = await this.pruneNow(lock);
      })
        .then(() => removed)
        .finally(() => {
          this.pruneRun = null;
        });
    }
    return this.pruneRun;
  }

  /**
   * Under the recount lock (`lock` is its connection): each copy is read a page of its primary key at a time, without
   * holding saves, in paced pieces that give way to page loads; the zero rows of a page are then deleted in short
   * transactions (time-sized chunks of at most FIX_CHUNK rows) without holding saves, and only if still zero then: the
   * delete re-reads each row under its row lock, so a row a save moved off zero (committed, or still writing: the
   * delete waits for it) is kept, and a save that adds to a row deleted meanwhile inserts it again (on conflict).
   */
  private async pruneNow(lock: PoolClient): Promise<number> {
    const started = Date.now();
    let removed = 0;
    let longestHold = 0;
    const sizer = chunkSizer();
    for (const c of COPIES) {
      const cols = copyList(c).split(", ");
      const list = cols.join(", ");
      const keys = cols.map((_, i) => `$${i + 1}`).join(", ");
      let after: string[] | null = null;
      for (;;) {
        await this.yieldToPages();
        const res: { rows: (Record<string, string> & { last: number })[] } = await this.paced(() =>
          lock.query<Record<string, string> & { last: number }>(
            `with p as (select ${list}, n from ${c.table}${after ? ` where (${list}) > (${keys})` : ""}
                        order by ${list} limit ${PRUNE_PAGE})
             (select ${list}, 1 as last from p order by ${cols.map((col) => `${col} desc`).join(", ")} limit 1)
             union all
             (select ${list}, 0 as last from p where n = 0)`,
            after ?? [],
          ),
        );
        const lastRow = res.rows.find((r) => r.last === 1);
        if (!lastRow) break;
        const zero = res.rows.filter((r) => r.last === 0).map((r) => Object.fromEntries(cols.map((col) => [col, r[col]])));
        for (let i = 0, step = sizer.size(); i < zero.length; ) {
          await this.yieldToPages();
          const take = zero.slice(i, i + step);
          i += take.length;
          const t = Date.now();
          let gone = 0;
          await this.applyingDifferences(lock, async (client) => {
            const del = await client.query(
              `delete from ${c.table} t
               using json_to_recordset($1::json) as x(${cols.map((col) => `${col} text`).join(", ")})
               where ${cols.map((col) => `t.${col} = x.${col}`).join(" and ")} and t.n = 0`,
              [JSON.stringify(take)],
            );
            gone = del.rowCount ?? 0;
          });
          removed += gone;
          if (this.atStep) await this.atStep("prune chunk");
          const ms = Date.now() - t;
          sizer.took(ms);
          step = sizer.size();
          longestHold = Math.max(longestHold, ms);
        }
        after = cols.map((col) => lastRow[col]);
      }
    }
    console.log(
      `[event totals] removed ${removed} zero rows from the copies in ${Math.round((Date.now() - started) / 100) / 10} s, longest delete ${longestHold} ms (saves not held)`,
    );
    return removed;
  }

  /**
   * Recount the totals of events whose occurred_at is in [from, to) (text bounds; null = open). Saves wait
   * meanwhile: events and items are locked against writes, so no save lands half in the old totals.
   */
  private async rebuildPiece(lock: PoolClient, from: string | null, to: string | null): Promise<void> {
    await this.holdingSaves(lock, (client) => this.recountRange(client, from, to));
  }

  /**
   * Run `fn` in a transaction that holds saves (events and items locked against writes).
   *
   * Taking the lock waits for the saves already writing, and every save that starts meanwhile queues behind that
   * request, so a slow save in flight would make the others wait for it plus the hold. So before each try, the
   * saves writing at that moment are waited for without requesting the lock (savesInFlightDone: new saves go
   * ahead meanwhile), and the try itself only waits a bounded time (HOLD_LOCK_WAITS); on timeout the request is
   * withdrawn and the queued saves go ahead. Only the last try waits as long as it takes, and then only for
   * saves that started after the previous wait, never behind a long save (an edit of a big past handover takes
   * 5–15 s at 15M events) that was already writing.
   *
   * With saves always in flight (~4/s at 15M events) the bounded tries rarely succeed, so only a recount from the
   * events (rebuildPiece) holds saves; differences are written without (applyingDifferences). Callers should hold
   * saves as few times as possible (fixRows writes small differences in one held transaction).
   *
   * Runs on `lock`, the connection holding the recount lock (every caller holds it), so a rebuild, fill, prune or
   * repair uses one pool connection: after a fresh database all four kept-table rebuilds run side by side, each on
   * one connection, leaving the rest of the small pool (createPool) for pages and saves (rebuild-locks.ts).
   */
  private async holdingSaves(lock: PoolClient, fn: (client: PoolClient) => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const wait = HOLD_LOCK_WAITS[attempt];
      await this.savesInFlightDone(lock);
      try {
        return await this.holdingSavesOnce(lock, fn, wait);
      } catch (err) {
        if (wait === undefined || (err as { code?: string } | null)?.code !== "55P03") throw err;
      }
    }
  }

  /**
   * Wait (at most SAVES_IN_FLIGHT_WAIT_MS) until the transactions writing to events or items right now have ended,
   * polling pg_locks instead of requesting a lock, so saves that start meanwhile are not queued. Later transactions
   * of the same connections don't count (matched by virtual transaction id). Polls on `lock` (holdingSaves), so the
   * wait takes no other pool connection.
   */
  private async savesInFlightDone(lock: PoolClient): Promise<void> {
    const sql = `select pid, virtualtransaction as vx from pg_locks
                 where locktype = 'relation' and granted and pid <> pg_backend_pid()
                   and database = (select oid from pg_database where datname = current_database())
                   and relation in ('events'::regclass, 'items'::regclass) and mode = any($1)`;
    const inFlight = async () => {
      const res = await lock.query<{ pid: number; vx: string }>(sql, [WRITE_MODES]);
      return new Set(res.rows.map((r) => `${r.pid}/${r.vx}`));
    };
    let waiting = await inFlight();
    const until = Date.now() + SAVES_IN_FLIGHT_WAIT_MS;
    while (waiting.size && Date.now() < until) {
      await sleep(15);
      const now = await inFlight();
      waiting = new Set([...waiting].filter((k) => now.has(k)));
    }
  }

  /**
   * Run `fn` (writes of differences: amounts added to rows, or rows deleted only if still zero) in a short transaction
   * that does not hold saves. Each row is locked only from its write to the commit, as a save locks it, so saves of
   * other rows go on and a save of the same row waits at most for this transaction. Each try waits a bounded time for
   * a row a save is writing (APPLY_LOCK_WAITS) and, on timeout or deadlock, rolls back, pauses so the saves go ahead,
   * and tries again. Runs on `client`, the recount lock's connection (as holdingSaves), so it takes no other pool
   * connection.
   */
  private async applyingDifferences(client: PoolClient, fn: (client: PoolClient) => Promise<void>): Promise<void> {
    const until = Date.now() + APPLY_GIVE_UP_MS;
    for (let attempt = 0; ; attempt++) {
      const wait = APPLY_LOCK_WAITS[Math.min(attempt, APPLY_LOCK_WAITS.length - 1)];
      try {
        await client.query("begin");
        await client.query("select set_config('lock_timeout', $1, true)", [`${wait}ms`]);
        await fn(client);
        await client.query("commit");
        return;
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        const code = (err as { code?: string } | null)?.code;
        if ((code !== "55P03" && code !== "40P01") || Date.now() > until) throw err;
      }
      await sleep(Math.min(1_000, 20 * 2 ** attempt));
    }
  }

  private async holdingSavesOnce(
    client: PoolClient,
    fn: (client: PoolClient) => Promise<void>,
    lockWaitMs: number | undefined,
  ): Promise<void> {
    try {
      await client.query("begin");
      if (lockWaitMs !== undefined) await client.query("select set_config('lock_timeout', $1, true)", [`${lockWaitMs}ms`]);
      await client.query("lock table events, items in share mode");
      // Only the wait for saves is bounded; `fn` runs with the server's default.
      if (lockWaitMs !== undefined) await client.query("select set_config('lock_timeout', '0', true)");
      await fn(client);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    }
  }

  /**
   * Inside a transaction holding saves: recount the totals of events in [from, to), moving the copies by the
   * difference (the hours' old rows leave them, the recounted ones are added).
   */
  private async recountRange(client: PoolClient, from: string | null, to: string | null): Promise<void> {
    const params: string[] = [];
    const hourCond: string[] = [];
    const eventCond: string[] = [];
    if (from !== null) {
      params.push(from);
      hourCond.push(`hour >= $${params.length}`);
      eventCond.push(`e.occurred_at >= $${params.length}`);
    }
    if (to !== null) {
      params.push(to);
      hourCond.push(`hour < $${params.length}`);
      eventCond.push(`e.occurred_at < $${params.length}`);
    }
    const where = (c: string[]) => (c.length ? c.join(" and ") : "true");
    // The hours' old totals leave the copies too (the recount adds the new ones to both).
    for (const { table, cols } of TOTAL_TABLES) {
      const copies = COPIES.filter((c) => c.source === table);
      await client.query(
        `with gone as (delete from ${table} where ${where(hourCond)} returning hour, ${cols.join(", ")}, n)
         ${copies.map((c, i) => `, c${i} as (${addToCopy(c, "gone", "-n")} returning 1)`).join("\n           ")}
         select 1`,
        params,
      );
    }
    await applyTotals(client, where(eventCond), params, 1);
  }

  /**
   * Compare the totals of the last two days with the events, and recount any hour that differs (and mend
   * the copies if anything is off). The comparison runs in small pieces, one hour (or one day of a per-day
   * copy) per statement, pausing between them and whenever page loads are waiting for a database connection,
   * so it never holds more than one connection for a few milliseconds at a time. Each piece is one statement
   * (one snapshot), so a save in progress cannot make a false difference. Only when a piece differs is the
   * recount lock taken, and those pieces are checked again under it before anything is recounted.
   */
  async checkRecent(): Promise<string[]> {
    return this.oneCheck(() => this.checkNow());
  }

  /**
   * Compare every copy with its hourly table over all of history: the all-time copies, and each day of the
   * per-day ones (checkRecent only looks at the last two days of those). Paced like checkRecent: one day of
   * history per statement, giving way to page loads, and nothing locked. The per-day copies are compared day by
   * day in one statement each (a snapshot). The all-time copies cannot be split by day, so the hourly rows of
   * older days are added up in this process, a day at a time, and the copy is read in one statement together
   * with the hourly rows of yesterday and today (where saves land). An old receipt edited meanwhile can still
   * make a false difference; so, as in checkRecent, only when something differs is the recount lock taken and
   * the differences read again from one consistent comparison (copyDrift), and only the differing rows are
   * mended (fixRows). Returns what was mended: the all-time copies' table names and the per-day copies' days.
   */
  async checkCopies(): Promise<string[]> {
    return this.oneCheck(() => this.checkCopiesNow());
  }

  /** Run one check at a time in this process; none while a rebuild runs here (it refills everything anyway). */
  private async oneCheck(fn: () => Promise<string[]>): Promise<string[]> {
    // A check already running may have read some hours before a change: wait for it, then check again.
    while (this.checkRun) await this.checkRun.catch(() => undefined);
    if (this.rebuildRun) return [];
    const run = fn();
    this.checkRun = run;
    try {
      return await run;
    } finally {
      this.checkRun = null;
    }
  }

  private async checkNow(): Promise<string[]> {
    const since = new Date(Date.now() + IST_MS - 2 * 86_400_000).toISOString().slice(0, 13);
    const suspects: string[] = [];
    for (const slice of hourSlices(since)) {
      await this.yieldToPages();
      // Only whole hours can be recounted on their own (a time in another format waits for a full rebuild).
      suspects.push(...(await this.paced(() => this.differingHours(slice))).filter(isHour));
    }
    let copiesSuspect = false;
    for (const slice of daySlices(since.slice(0, 10))) {
      await this.yieldToPages();
      if (await this.paced(() => this.copiesDiffer(slice))) {
        copiesSuspect = true;
        break;
      }
    }
    if (!suspects.length && !copiesSuspect) return [];
    let hours: string[] = [];
    // Skipped when a rebuild (or another repair) is running anywhere: it recounts everything anyway.
    await this.withRecountLock(false, async (lock) => {
      hours = await this.repair(lock, suspects, copiesSuspect, since.slice(0, 10));
    });
    return hours;
  }

  private async checkCopiesNow(): Promise<string[]> {
    const st = await this.pool.query<{ copies_built: boolean }>("select copies_built from event_totals_state where id = 1");
    if (!st.rows[0]?.copies_built) return []; // being filled from the hourly tables anyway
    // Hours from `recent` on (yesterday and today, IST) are read together with the all-time copies; older ones a day at a time.
    const recent = new Date(Date.now() + IST_MS - 86_400_000).toISOString().slice(0, 10);
    // The first day anything is kept for (each min() reads one end of a primary key index).
    const firsts = await this.pool.query<{ lo: string | null }>(
      [...TOTAL_TABLES.map((t) => `select min(hour) as lo from ${t.table}`), ...DAY_TABLES.map((t) => `select min(day) from ${t.table}`)].join(
        " union all ",
      ),
    );
    let start = recent;
    for (const { lo } of firsts.rows) {
      const d = lo?.slice(0, 10);
      if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && d < start) start = d;
    }
    // Text bounds: the first slice also holds any hour or day in an odd format sorting before `start`.
    const slices: Slice[] = [["", start], ...daySlices(start)];
    const days = new Set<string>();
    // Per all-time copy: its groups' hourly rows before `recent`, added up (key: the group's values as JSON).
    const older = TOTAL_TABLES.map(() => new Map<string, number>());
    for (const slice of slices) {
      await this.yieldToPages();
      for (const d of await this.paced(() => this.differingDays(slice))) days.add(d);
      if (slice[1] === null || slice[1] > recent) continue;
      for (const [i, { table, cols }] of TOTAL_TABLES.entries()) {
        await this.yieldToPages();
        const res = await this.paced(() =>
          this.pool.query<Record<string, string>>(
            `select ${cols.join(", ")}, sum(n)::text as n from ${table} where hour >= $1 and hour < $2
             group by ${cols.join(", ")}`,
            slice,
          ),
        );
        for (const r of res.rows) {
          const key = JSON.stringify(cols.map((c) => r[c]));
          older[i].set(key, (older[i].get(key) ?? 0) + Number(r.n));
        }
      }
    }
    let allSuspect = false;
    for (const [i, { table, all, cols }] of TOTAL_TABLES.entries()) {
      await this.yieldToPages();
      // The copy minus the recent hourly rows, per group (one statement: a save landing now moves both alike).
      const res = await this.paced(() =>
        this.pool.query<Record<string, string>>(
          `select ${cols.join(", ")}, sum(n)::text as n
           from (select ${cols.join(", ")}, n from ${all}
                 union all select ${cols.join(", ")}, -n from ${table} where hour >= $1) x
           group by ${cols.join(", ")}`,
          [recent],
        ),
      );
      const left = new Map(older[i]);
      for (const r of res.rows) {
        const key = JSON.stringify(cols.map((c) => r[c]));
        if (Number(r.n) !== (left.get(key) ?? 0)) allSuspect = true;
        left.delete(key);
      }
      if ([...left.values()].some((n) => n !== 0)) allSuspect = true;
    }
    if (!days.size && !allSuspect) return [];
    let mended: string[] = [];
    // Skipped when a rebuild (or a repair) is running anywhere: it refills or mends the copies anyway.
    await this.withRecountLock(false, async (lock) => {
      const started = Date.now();
      const drift = await this.copyDrift(lock, [...days].sort());
      const off = new Set<string>();
      for (const { table, rows } of drift) {
        if (DAY_TABLES.some((t) => t.table === table)) for (const r of rows) off.add(r.day);
        else if (rows.length) off.add(table);
      }
      if (!off.size) return; // a save moved things between the paced reads: nothing is actually wrong
      const held = await this.fixRows(lock, drift, { copiesBuilt: true });
      mended = [...off].sort();
      this.lastRepair = `${new Date().toISOString()}: mended the copies of ${mended.join(", ")}`;
      console.warn(
        `[event totals] copies did not match the hourly totals: mended ${mended.join(", ")} ` +
          `(took ${Math.round((Date.now() - started) / 100) / 10} s, longest write ${held} ms)`,
      );
    });
    return mended;
  }

  /** Wait while page loads are queued for a database connection (at most a few seconds). */
  private async yieldToPages(): Promise<void> {
    for (let i = 0; i < 100 && this.pool.waitingCount > 0; i++) await sleep(30);
  }

  /** Run one piece of the check, then pause as long as it took: the check uses at most half of one connection. */
  private async paced<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const out = await fn();
    await sleep(Math.max(5, Date.now() - started));
    return out;
  }

  /** The hours in [lo, hi) (text bounds; hi null = open) whose totals differ from the events. */
  private async differingHours([lo, hi]: Slice): Promise<string[]> {
    const params = hi === null ? [lo] : [lo, hi];
    const upper = (col: string) => (hi === null ? "" : ` and ${col} < $2`);
    const res = await this.pool.query<{ hour: string }>(
      `with ev as (select substr(occurred_at, 1, 13) as hour, count(*)::bigint as n from events
                   where occurred_at >= $1${upper("occurred_at")} group by 1),
            a as (select hour, sum(n)::bigint as n from event_totals_hubs where hour >= $1${upper("hour")} group by 1),
            b as (select hour, sum(n)::bigint as n from event_totals where hour >= $1${upper("hour")} group by 1)
       select coalesce(ev.hour, a.hour, b.hour) as hour
       from ev full join a on a.hour = ev.hour full join b on b.hour = coalesce(ev.hour, a.hour)
       where coalesce(ev.n, 0) <> coalesce(a.n, 0) or coalesce(ev.n, 0) <> coalesce(b.n, 0)`,
      params,
    );
    return res.rows.map((r) => r.hour);
  }

  /** Whether a per-day copy differs from the hourly rows added up, on the days in [lo, hi) (hi null = open). */
  private async copiesDiffer(slice: Slice): Promise<boolean> {
    return (await this.differingDays(slice)).length > 0;
  }

  /** The days in [lo, hi) (hi null = open) on which a per-day copy differs from the hourly rows added up. */
  private async differingDays([lo, hi]: Slice): Promise<string[]> {
    // One statement: one snapshot, so a save in progress cannot make a false difference.
    const params = hi === null ? [lo] : [lo, hi];
    const upper = (col: string) => (hi === null ? "" : ` and ${col} < $2`);
    const checks = COPIES.filter((c) => c.day).map((c) => {
      const list = copyList(c);
      return `select day from (${copySelect(c, `(select * from ${c.source} where hour >= $1${upper("hour")}) h`, "n")} having sum(n) <> 0) h (${list}, n)
         full join (select ${list}, n from ${c.table} where day >= $1${upper("day")} and n <> 0) a using (${list})
         where coalesce(h.n, 0) <> coalesce(a.n, 0)`;
    });
    const res = await this.pool.query<{ day: string }>(checks.join("\n       union\n       "), params);
    return res.rows.map((r) => r.day);
  }

  /**
   * How far each copy is from its hourly table added up, per group (copy minus hourly; only groups that differ):
   * the all-time copies (copyTableDrift), and the per-day copies on `days`. Read without holding saves: every save
   * moves a copy and its hourly table by the same amounts in one statement, so the difference does not change
   * while saves go on (only a recount could, and the caller holds the recount lock). Each per-day comparison is
   * one statement (one snapshot); each all-time one is one snapshot read in paced pieces on `lock`.
   */
  private async copyDrift(lock: PoolClient, days: string[]): Promise<Drift> {
    const out: Drift = [];
    for (const c of COPIES) {
      if (!c.day) {
        out.push(await this.copyTableDrift(lock, c));
        continue;
      }
      const list = copyList(c);
      for (const day of days) {
        await this.yieldToPages();
        // A day in the stored format is a range of hours (read through the hour index); any other (a time in an
        // odd format) is matched by its first 10 characters alone.
        const isDay = /^\d{4}-\d{2}-\d{2}$/.test(day);
        const source = `(select * from ${c.source} where ${isDay ? "hour >= $1 and hour < $2 and " : ""}substr(hour, 1, 10) = $1) s`;
        const res = await this.pool.query<Record<string, string>>(
          `select ${list}, (coalesce(a.n, 0) - coalesce(h.n, 0))::text as d
           from (${copySelect(c, source, "n")}) h (${list}, n)
           full join (select ${list}, n from ${c.table} where day = $1) a using (${list})
           where coalesce(a.n, 0) <> coalesce(h.n, 0)`,
          isDay ? [day, nextDay(day)] : [day],
        );
        out.push({ table: c.table, cols: list.split(", "), rows: res.rows });
      }
    }
    return out;
  }

  /**
   * How far a whole copy (all-time, or per-day over every day) is from its whole hourly table added up (copy minus
   * hourly; only groups that differ).
   * At millions of events that is seconds of reading, so it runs in small pieces that give way to page loads
   * (yieldToPages, paced), all in one repeatable-read transaction on `lock` (the connection already held for the
   * recount lock, so no other pool connection is kept): every piece sees the same snapshot, so the pieces add up
   * to one consistent difference.
   *
   * The pieces only append to a temporary table split into parts by a hash of the group (appending is several times
   * cheaper than adding into existing rows): the copy's rows, then the hourly rows taken off, each a page of its
   * primary key at a time (each page sized so a piece reads for about a tenth of a second). Last, each part is
   * added up on its own: the groups whose sum is not zero.
   */
  private async copyTableDrift(lock: PoolClient, c: (typeof COPIES)[number]): Promise<Drift[number]> {
    const cols = copyList(c).split(", ");
    const list = cols.join(", ");
    // The copy's columns as read from its hourly table (a per-day copy's day is its hour's first 10 characters).
    const fromHours = [...(c.day ? ["substr(hour, 1, 10) as day"] : []), ...c.cols].join(", ");
    const started = Date.now();
    let pieces = 0;
    let longest = 0;
    let lastMs = 0; // reading time of the last piece (without the pauses around it)
    const piece = async <T>(fn: () => Promise<T>): Promise<T> => {
      await this.yieldToPages();
      return this.paced(async () => {
        const t = Date.now();
        const out = await fn();
        lastMs = Date.now() - t;
        pieces++;
        longest = Math.max(longest, lastMs);
        return out;
      });
    };
    await lock.query("begin isolation level repeatable read");
    try {
      // About 100,000 hourly rows per part (the planner's estimate), so adding up one part is a short piece.
      const est = await lock.query<{ rows: number }>("select greatest(reltuples, 0)::float8 as rows from pg_class where oid = $1::regclass", [
        c.source,
      ]);
      const parts = Math.min(32, Math.max(1, Math.ceil(Number(est.rows[0]?.rows ?? 0) / 100_000)));
      const part = `(hashtext(concat_ws(chr(1), ${list})) & 2147483647) % ${parts}`;
      await lock.query(
        `create temp table copy_drift (${cols.map((col) => `${col} text not null`).join(", ")}, n bigint not null,
           part int not null) partition by list (part)`,
      );
      for (let k = 0; k < parts; k++) {
        await lock.query(`create temp table copy_drift_${k} partition of copy_drift for values in (${k})`);
      }
      // The copy's rows (sign 1), then the hourly rows taken off (sign -1), each read a page of its primary key at
      // a time (keyset paging, so every row is read once, whatever its hour looks like) and added up by the copy's
      // columns within the page. Pages are sized by rows, not by hours: reading costs about the same per row, so a
      // page's time doesn't jump at quiet nights or gaps in the history (hour ranges grown there overshot ~8x).
      const sourceKey = ["hour", ...(TOTAL_TABLES.find((t) => t.table === c.source)?.cols ?? c.cols)];
      const pages = async (table: string, keyCols: string[], select: string, sign: 1 | -1) => {
        const key = keyCols.join(", ");
        const params = keyCols.map((_, i) => `$${i + 1}`).join(", ");
        let size = COPY_PAGING.first;
        let after: string[] | null = null;
        for (;;) {
          const last: string[] | null = await piece(async () => {
            const res = await lock.query<Record<string, string>>(
              `with p as (select ${key}, n from ${table}${after ? ` where (${key}) > (${params})` : ""}
                         order by ${key} limit ${size}),
                    ins as (insert into copy_drift select ${list}, n, ${part} from (
                              select ${select}, ${sign === 1 ? "" : "-"}sum(n) as n from p
                              group by ${cols.map((_, i) => i + 1).join(", ")} having sum(n) <> 0) s)
               select ${key} from p order by ${keyCols.map((col) => `${col} desc`).join(", ")} limit 1`,
              after ?? [],
            );
            const row = res.rows[0];
            return row ? keyCols.map((col) => row[col]) : null;
          });
          if (!last) break;
          after = last;
          // aim for 50–200 ms of reading per piece
          if (lastMs > 200) size = Math.max(COPY_PAGING.min, size >> 1);
          else if (lastMs < 50) size = Math.min(COPY_PAGING.max, size * 2);
        }
      };
      await pages(c.table, cols, list, 1);
      await pages(c.source, sourceKey, fromHours, -1);
      const rows: Record<string, string>[] = [];
      for (let k = 0; k < parts; k++) {
        const res = await piece(() =>
          lock.query<Record<string, string>>(
            `select ${list}, sum(n)::text as d from copy_drift_${k} group by ${list} having sum(n) <> 0`,
          ),
        );
        rows.push(...res.rows);
      }
      await lock.query("drop table copy_drift");
      await lock.query("commit");
      console.log(
        `[event totals] compared ${c.table} with ${c.source} in ${pieces} pieces over ${Math.round((Date.now() - started) / 100) / 10} s (longest ${longest} ms): ${rows.length} groups differ`,
      );
      return { table: c.table, cols, rows };
    } catch (err) {
      // Rolling back also drops the temporary tables.
      await lock.query("rollback").catch(() => undefined);
      throw err;
    }
  }


  /**
   * How far the hourly tables are from the events, per group, in each of `hours` (totals minus events; only
   * groups that differ). Read without holding saves, for the same reason as copyDrift: a save changes events
   * and their totals together, so the difference stays the same. One statement per table and hour (a snapshot).
   */
  private async hourDrift(hours: string[]): Promise<Drift> {
    const out: Drift = [];
    for (const { table, cols } of TOTAL_TABLES) {
      const list = ["hour", ...cols].join(", ");
      const fine = cols.map((c) => `${SOURCE[c]} as ${c}`).join(", ");
      for (const h of hours) {
        // Text bounds, as a recount of the hour uses: an odd time in them is moved to its own hour key.
        const res = await this.pool.query<Record<string, string>>(
          `select ${list}, (coalesce(t.n, 0) - coalesce(ev.n, 0))::text as d
           from (select ${HOUR_SQL} as hour, ${fine}, count(*) as n
                 from events e left join items i on i.item_id = e.item_id
                 where e.occurred_at >= $1 and e.occurred_at < $2
                 group by ${["hour", ...cols].map((_, i) => i + 1).join(", ")}) ev
           full join (select ${list}, n from ${table} where hour >= $1 and hour < $2) t using (${list})
           where coalesce(t.n, 0) <> coalesce(ev.n, 0)`,
          [h, addHours(h, 1)],
        );
        out.push({ table, cols: ["hour", ...cols], rows: res.rows });
      }
    }
    return out;
  }

  /**
   * Take differences found by hourDrift / copyDrift off their tables (a difference holds while saves go on, so it can
   * be applied in any number of pieces). `hours`: hourly rows of these hours left at zero are removed.
   * `copiesBuilt`: the drift is the copies'; they are marked usable once it is applied.
   *
   * Saves are never held (applyingDifferences): a difference is an amount added to a row, as every save's change is,
   * so the two commute under the rows' own locks; saves writing other rows never wait, and one writing the same row
   * waits only for this short transaction.
   *
   * At most FIX_CHUNK rows (the usual case: a repair finds a handful): everything, including marking the copies
   * usable, in one transaction. That is atomic, so pages keep counting from the copies throughout (old numbers until
   * it commits, mended ones after). More rows (e.g. the first fill of empty copies): chunks sized by time (chunkSizer,
   * at most FIX_CHUNK rows), and since the copies are part-mended in between, counts stop using them (copies_built
   * false) until the last chunk marks them usable again. Returns the longest transaction in ms.
   */
  private async fixRows(lock: PoolClient, drift: Drift, opts: { hours?: string[]; copiesBuilt?: boolean }): Promise<number> {
    // Every differing row, table by table (each table's rows are written in key order: see applyDifferences).
    const all = drift.flatMap(({ table, cols, rows }) => rows.map((row) => ({ table, cols, row })));
    if (!all.length && !opts.hours?.length) {
      // Nothing differs: the copies already equal the hourly rows (saves keep them so), nothing to write.
      if (opts.copiesBuilt) await this.pool.query("update event_totals_state set copies_built = true where id = 1 and not copies_built");
      return 0;
    }
    // Several transactions: the copies are part-mended in between (a no-op on first use, where it is already false).
    if (all.length > FIX_CHUNK.rows && opts.copiesBuilt) await this.pool.query("update event_totals_state set copies_built = false where id = 1");
    const sizer = chunkSizer();
    let longest = 0;
    for (let i = 0; ; ) {
      // The first chunk is a whole FIX_CHUNK, so differences that fit one are written (and marked) atomically.
      const take = all.slice(i, i + (i === 0 ? FIX_CHUNK.rows : sizer.size()));
      i += take.length;
      const last = i >= all.length;
      if (i > take.length) await this.yieldToPages();
      const t = Date.now();
      await this.applyingDifferences(lock, async (client) => {
        const parts = new Map<string, { cols: string[]; rows: Record<string, string>[] }>();
        for (const { table, cols, row } of take) {
          const part = parts.get(table) ?? { cols, rows: [] };
          part.rows.push(row);
          parts.set(table, part);
        }
        for (const [table, { cols, rows }] of parts) {
          const list = cols.join(", ");
          const pos = cols.map((_, k) => k + 1).join(", ");
          await client.query(
            `insert into ${table} as t (${list}, n)
             select ${list}, -d from json_to_recordset($1::json) as x(${cols.map((col) => `${col} text`).join(", ")}, d bigint)
             order by ${pos}
             on conflict (${list}) do update set n = t.n + excluded.n`,
            [JSON.stringify(rows)],
          );
        }
        if (!last) return;
        for (const h of opts.hours ?? []) {
          for (const { table } of TOTAL_TABLES) {
            await client.query(`delete from ${table} where hour >= $1 and hour < $2 and n = 0`, [h, addHours(h, 1)]);
          }
        }
        if (opts.copiesBuilt) await client.query("update event_totals_state set copies_built = true where id = 1");
      });
      const ms = Date.now() - t;
      sizer.took(ms);
      longest = Math.max(longest, ms);
      if (last) return longest;
      if (opts.copiesBuilt && this.atStep) await this.atStep("copies chunk");
    }
  }

  /**
   * Under the recount lock: check the suspect hours (and the recent per-day copies) again, recount the hours
   * that still differ, and mend the copies when anything was off.
   *
   * Nothing is recounted from scratch while saves wait: the wrong hours' rows are compared with their events
   * without holding saves (hourDrift), and only the differences are applied, in short transactions that lock only those rows.
   * Then the affected days' per-day rows and the all-time copies are compared with the corrected hourly rows
   * the same way (copyDrift; the all-time ones in paced pieces of one snapshot) and mended. Saves wait a few milliseconds, never for an hour's events or the whole
   * history.
   *
   * Pages keep using the copies while they are compared (they show the numbers they showed before the check: the hour
   * fixes change only the hourly rows), and while the differences are written when they fit in one held transaction
   * (fixRows); only bigger differences switch counts to the hourly rows, for the seconds they take to write.
   */
  private async repair(lock: PoolClient, suspects: string[], copiesSuspect: boolean, sinceDay: string): Promise<string[]> {
    const found = new Set<string>();
    for (const h of new Set(suspects)) {
      for (const d of await this.differingHours([h, addHours(h, 1)])) if (isHour(d)) found.add(d);
    }
    const hours = [...found].sort();
    const days = new Set(hours.map((h) => h.slice(0, 10)));
    if (copiesSuspect) {
      for (const slice of daySlices(sinceDay)) {
        await this.yieldToPages();
        for (const d of await this.differingDays(slice)) days.add(d);
      }
    }
    const copiesOff = days.size > 0;
    if (copiesOff) {
      const started = Date.now();
      let longestHold = 0;
      if (hours.length) {
        const off = await this.hourDrift(hours);
        longestHold = Math.max(longestHold, await this.fixRows(lock, off, { hours }));
      }
      // Compared while pages still count from the copies (see the class comment).
      const drift = await this.copyDrift(lock, [...days].sort());
      longestHold = Math.max(longestHold, await this.fixRows(lock, drift, { copiesBuilt: true }));
      console.log(
        `[event totals] repair took ${Math.round((Date.now() - started) / 100) / 10} s, longest write ${longestHold} ms`,
      );
    }
    if (hours.length || copiesOff) {
      const what = [
        hours.length ? `recounted ${hours.join(", ")}` : "",
        copiesOff ? `mended the copies of ${[...days].sort().join(", ")}` : "",
      ];
      this.lastRepair = `${new Date().toISOString()}: ${what.filter(Boolean).join("; ")}`;
      console.warn(`[event totals] totals did not match: ${what.filter(Boolean).join("; ")}`);
    }
    return hours;
  }
}

/** Rows by which tables differ from what they should hold: `d` (text) is to be taken off each group's n. */
type Drift = { table: string; cols: string[]; rows: Record<string, string>[] }[];

/** Text bounds [lo, hi) of one piece of the regular check; hi null: everything from lo on. */
type Slice = [string, string | null];

/** One slice per hour from `since` (YYYY-MM-DDTHH) to the current IST hour, then one open slice after it. */
function hourSlices(since: string): Slice[] {
  const now = new Date(Date.now() + IST_MS).toISOString().slice(0, 13);
  const out: Slice[] = [];
  let h = since;
  for (; h <= now; h = addHours(h, 1)) out.push([h, addHours(h, 1)]);
  out.push([h, null]);
  return out;
}

/** One slice per day from `since` (YYYY-MM-DD) to the current IST day, then one open slice after it. */
function daySlices(since: string): Slice[] {
  const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
  const out: Slice[] = [];
  let d = since;
  for (; d <= today; d = nextDay(d)) out.push([d, nextDay(d)]);
  out.push([d, null]);
  return out;
}

/**
 * Sizes chunks of differences by time: each written in about 20–100 ms (halved when slower, doubled when quicker),
 * between 100 rows and FIX_CHUNK rows, so a cold or busy table doesn't keep rows locked for long.
 */
function chunkSizer(): { size(): number; took(ms: number): void } {
  let size = FIX_CHUNK.rows;
  const min = () => Math.min(100, FIX_CHUNK.rows);
  return {
    size: () => Math.max(min(), Math.min(FIX_CHUNK.rows, size)),
    took(ms: number) {
      if (ms > 100) size = Math.max(min(), size >> 1);
      else if (ms < 20) size = Math.min(FIX_CHUNK.rows, size * 2);
    },
  };
}

const isHour = (h: string) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(h);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function nextDay(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}
