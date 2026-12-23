import type { Pool, PoolClient } from "pg";
import { typeSql } from "./event-totals";
import { refreshSpans, spansDiffer, type SpanChange } from "./fo-spans";
import { HoldStats, holdingSaves, logHolds, withHoldStats } from "./hold-saves";
import { REBUILD_LOCKS, nextPieceSize } from "./rebuild-locks";
import { alertSpansCheck, postSpansCheckAlert, spansCheckAlertDue, spansStreakAnnounced } from "../spans-check-alert";

/**
 * Every FO check-out (an event with action check_out and status_after with_fo), with the time the item next
 * moved, so the dashboard's field usage panel reads one small table instead of looking up "the next
 * movement" of each check-out among millions of events.
 *
 * `fo_checkouts` (db/schema.sql) has one row per FO check-out event: its filter columns (item_id, occurred_at,
 * to_id, to_person, hub, from_hub) copied from the event, its _seq as `seq`, and `next_at` / `next_seq`: the
 * item's first later event that is not a correction (ordered by occurred_at, then _seq), or null while the
 * item is still out. It is the same "next movement" PostgresBackend.foUse used to look up for every read.
 *
 * The app keeps it up to date itself, in the same transaction as every write to events (no database
 * triggers: Publish drops them). A save of events of an item at time t can only change that item's check-outs
 * at or after t, and the one before t whose next movement is at or after t (or that is still open), so only
 * those rows are recomputed (refresh). Saves of the same item take a per-item lock first, so two saves of one
 * item at once cannot each miss the other's event.
 *
 * A month holds millions of check-outs at 5 lakh events a day, so `fo_use_days` adds them up per IST day of
 * the check-out, item, FO (to_id, to_person) and hub (hub, from_hub): how many, and the seconds the finished
 * ones lasted. Field usage over whole days reads that, plus the check-outs still open (next_at null, at most
 * one per item), whose time runs until now. Every change to fo_checkouts is added to / taken from it in the
 * same statement. Each row also keeps the item's type and its open check-outs (open_n, open_s), so the read
 * needs neither items nor fo_checkouts and comes from one covering index (item_type, day).
 *
 * `fo_checkouts_state` says whether the table can be trusted, like event_totals_state: anything that writes
 * events behind the app's back (the Supabase copy in move.ts) bumps `gen`; `days_v2` says fo_use_days is in
 * the current layout. A rebuild builds side copies and swaps them in (see FoCheckouts), so reads stay fast
 * meanwhile; only the date ranges it has not reached yet, after events were changed outside the app, are
 * worked out from the events (correct, just slow).
 */

type Db = Pool | PoolClient;

/** Advisory locks: (FO_LOCK_CLASS, hashtext(item_id)) per item while its rows are recomputed. */
export const FO_LOCK_CLASS = 81_520;
/**
 * One rebuild at a time across server processes (bigint key space, separate from the per-item locks); its own
 * key, so the other kept tables' rebuilds run alongside (rebuild-locks.ts).
 */
const REBUILD_LOCK = REBUILD_LOCKS.foCheckouts;
/**
 * Held shared by a read from its look at fo_checkouts_state until its query has run (FoCheckouts.read), and
 * exclusively by the steps that replace tables a read may have picked (swapping the side copies in, starting
 * fresh side copies), so a read never queries a table renamed, dropped or emptied after it chose it.
 */
export const READ_LOCK = 815_204_773;

/** Rebuild pieces: events in the first one, and the time each should hold saves for (ms). */
const PIECE_START = 2000;
const PIECE_MS = 200;

/**
 * The check of every item's spans (FoCheckouts.checkSpans): once a day, the first time 45 minutes after the server
 * starts (after the first page loads, and apart from the event totals' daily check at 30 minutes).
 */
const SPANS_CHECK_EVERY_MS = 24 * 3600_000;
const FIRST_SPANS_CHECK_AFTER_MS = 45 * 60_000;
/**
 * Items in the first piece of the spans check; later pieces are sized by time (PIECE_MS, down to one item). Small,
 * because the first piece reads cold pages: at ~2,000 day rows per item (a 5 lakh/day block) a first piece of 50
 * items took ~9 s, and pieces held at 5 items still took 0.3-1.6 s cold (scripts/LOAD-TEST.md).
 */
const SPANS_CHECK_START = 2;
/**
 * Time each piece of the spans check aims for (ms). Below the rebuilds' PIECE_MS because a piece's time is mostly
 * cold page reads that its size can't foresee: aiming at 200 ms, 24% of pieces went over 0.3 s under page and save
 * load at that scale.
 */
const SPANS_CHECK_MS = 150;
/** Items fixed per transaction (each one's spans rewritten under its item lock). */
const SPANS_FIX_CHUNK = 20;
/** How often a process (from its first page read, i.e. soon after a start) retries a spans check alert still owed. */
const SPANS_ALERT_RETRY_MS = 10 * 60_000;
/** A process posting an owed alert holds it this long; after that (e.g. it was restarted mid-post) another may. */
const SPANS_ALERT_CLAIM = "5 minutes";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The first `n` item ids after `after` that have day rows or spans, in order: skip scans of both tables' item_id
 * indexes (one index step per item), never a read of all their rows.
 */
async function nextItemIds(db: Db, after: string, n: number): Promise<string[]> {
  const skip = (name: string, table: string) => `
    ${name}(id, k) as (
      (select item_id, 1 from ${table} where item_id > $1 order by item_id limit 1)
      union all
      select (select item_id from ${table} where item_id > t.id order by item_id limit 1), t.k + 1
      from ${name} t where t.id is not null and t.k < $2)`;
  const res = await db.query<{ id: string }>(
    `with recursive ${skip("d", "fo_use_days")}, ${skip("s", "fo_use_spans")}
     select id from (select id from d union select id from s) x where id is not null order by id limit $2`,
    [after, n],
  );
  return res.rows.map((r) => r.id);
}

/** What the last check of the spans found (FoCheckouts.checkSpans). */
export interface SpansCheck {
  checked: number;
  /** Items whose prev_d / spans differed from their day rows and were rewritten. */
  fixed: string[];
  ms: number;
}

/** The occurred_at `size` events before `to` (null = from the newest), or null when fewer are left. */
async function nextTimeBound(db: Db, to: string | null, size: number): Promise<string | null> {
  const res = await db.query<{ t: string }>(
    `select occurred_at as t from events ${to === null ? "" : "where occurred_at < $2"}
     order by occurred_at desc offset $1 limit 1`,
    to === null ? [size] : [size, to],
  );
  return res.rows[0]?.t ?? null;
}

/** The fo_use_days key columns (besides day). */
export const FO_DAY_COLS = ["item_id", "to_id", "to_person", "hub", "from_hub"];

/** Times in the stored format: only these are worked into durations when saved (others count 0 s). */
const TIME_OK = (c: string) => `${c} ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}([+-]\\d{2}:\\d{2}|Z)$'`;

/** Seconds a finished check-out (row alias `r`) lasted; 0 while still out. The same sum foUse made per read. */
const SECS_SQL = (r: string) =>
  `case when ${r}.next_at is not null and ${TIME_OK(`${r}.next_at`)} and ${TIME_OK(`${r}.occurred_at`)} ` +
  `then greatest(0, extract(epoch from (${r}.next_at::timestamptz - ${r}.occurred_at::timestamptz))) else 0 end`;

/** An item's type as kept in fo_use_days.item_type: typeSql of its items row (alias `i`, left-joined), '' without one. */
const ITEM_TYPE_SQL = (i: string) => `(case when ${i}.item_id is null then '' else ${typeSql(i)} end)`;

/** A still-open check-out (row alias `r`) whose time can be read: counted in open_n / open_s. */
const OPEN_SQL = (r: string) => `${r}.next_at is null and ${TIME_OK(`${r}.occurred_at`)}`;

/**
 * A CTE adding (sign 1) or taking away (-1) the fo_checkouts rows of CTE `rows` to or from fo_use_days, with
 * the item's current type, and the open ones (time so far = open_n * now - open_s; whole seconds, so adding
 * and taking away the same check-out leaves exactly 0).
 */
const DAYS_CTE = (name: string, rows: string, sign: 1 | -1, days: string) => {
  const key = ["day", ...FO_DAY_COLS].join(", ");
  const groups = [1, ...FO_DAY_COLS.map((_, i) => i + 2), FO_DAY_COLS.length + 2].join(", ");
  return `${name} as (
    insert into ${days} as t (${key}, item_type, uses, secs, open_n, open_s)
    select substr(r.occurred_at, 1, 10), ${FO_DAY_COLS.map((c) => `r.${c}`).join(", ")}, ${ITEM_TYPE_SQL("i")},
      ${sign} * count(*)::int,
      ${sign} * coalesce(sum(${SECS_SQL("r")}), 0)::float8,
      ${sign} * (count(*) filter (where ${OPEN_SQL("r")}))::int,
      ${sign} * coalesce(sum(extract(epoch from r.occurred_at::timestamptz)) filter (where ${OPEN_SQL("r")}), 0)::float8
    from ${rows} r left join items i on i.item_id = r.item_id
    group by ${groups} order by ${groups}
    on conflict (${key}) do update set uses = t.uses + excluded.uses, secs = t.secs + excluded.secs,
      open_n = t.open_n + excluded.open_n, open_s = t.open_s + excluded.open_s, item_type = excluded.item_type
    returning 1)`;
};

/** The live tables, and the side copies a rebuild fills before swapping them in (see FoCheckouts). */
export interface FoTables {
  checkouts: string;
  days: string;
}
export const LIVE: FoTables = { checkouts: "fo_checkouts", days: "fo_use_days" };
export const NEXT: FoTables = { checkouts: "fo_checkouts_next", days: "fo_use_days_next" };

/**
 * The tables a save must keep up to date: the live ones, and the side copies while a rebuild fills them
 * (next_gen set). Read inside the save's transaction after it locked events / items ROW EXCLUSIVE, so a
 * rebuild that starts later builds every piece after this save commits (a piece locks them SHARE).
 */
async function writeTargets(db: PoolClient): Promise<FoTables[]> {
  const res = await db.query<{ on: boolean }>(
    `select next_gen <> 0 and to_regclass('${NEXT.checkouts}') is not null and to_regclass('${NEXT.days}') is not null as on
     from fo_checkouts_state where id = 1`,
  );
  return res.rows[0]?.on ? [LIVE, NEXT] : [LIVE];
}

/**
 * After any write to items (in this transaction, after the write, so this transaction holds the items rows):
 * the fo_use_days rows of these items take the type the items have now. Checked under the per-item locks for
 * every written item, not only the ones the writer thought changed: a writer that read the old type before
 * another one changed it (and so saw "no change") still puts the rows back to the type it writes. All rows of
 * an item have one type (always set together under its lock), so one row per item is looked at; only items
 * whose rows differ are updated. A save of the same items waits for the lock, then reads the new items row.
 */
export async function foTypesSync(db: PoolClient, itemIds: string[]): Promise<void> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return;
  await lockItems(db, ids);
  for (const t of await writeTargets(db)) {
    // The spans are kept for the live day rows only (a rebuild fills them after its swap).
    const spans = t === LIVE ? ", spans as (update fo_use_spans u set item_type = s.t from stale s where u.item_id = s.id and u.item_type <> s.t)" : "";
    await db.query(
      `with want as (
         select x.id, coalesce((select ${typeSql("i")} from items i where i.item_id = x.id), '') as t
         from unnest($1::text[]) as x(id)),
       stale as (
         select w.id, w.t from want w
         cross join lateral (select f.item_type from ${t.days} f where f.item_id = w.id limit 1) f
         where f.item_type <> w.t)${spans}
       update ${t.days} f set item_type = s.t from stale s where f.item_id = s.id and f.item_type <> s.t`,
      [ids],
    );
  }
}

/** An item and its history deleted (in that transaction): its rows go from every table saves keep. */
export async function foDeleteItem(db: PoolClient, itemId: string): Promise<void> {
  await lockItems(db, [itemId]);
  for (const t of await writeTargets(db)) {
    await db.query(`delete from ${t.checkouts} where item_id = $1`, [itemId]);
    await db.query(`delete from ${t.days} where item_id = $1`, [itemId]);
  }
  await db.query("delete from fo_use_spans where item_id = $1", [itemId]);
}

export const FO_COLS = ["event_id", "item_id", "occurred_at", "seq", "to_id", "to_person", "hub", "from_hub", "next_at", "next_seq"];

/**
 * Rows for the FO check-outs among events `c` matching `cond`: each with its next movement (the same lookup
 * PostgresBackend.foUse made before this table existed), written to tables `t`.
 */
const COMPUTE_SQL = (from: string, cond: string, t: FoTables, rows = false) => `
  with ins as (
  insert into ${t.checkouts} (${FO_COLS.join(", ")})
  select c.event_id, c.item_id, c.occurred_at, c._seq, c.to_id, c.to_person, c.hub, c.from_hub, nx.occurred_at, nx._seq
  from ${from}
  left join lateral (
    select n.occurred_at, n._seq from events n
    where n.item_id = c.item_id and n.action <> 'correct' and (n.occurred_at, n._seq) > (c.occurred_at, c._seq)
    order by n.occurred_at, n._seq limit 1
  ) nx on true
  where c.action = 'check_out' and c.status_after = 'with_fo' and (${cond})
  on conflict (event_id) do update set
    ${FO_COLS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}
  returning *),
  ${DAYS_CTE("days", "ins", 1, t.days)}
  ${rows ? `select ${FO_ROW_COLS} from ins where (select count(*) from days) >= 0` : "select count(*) from days"}`;

/** What a check-out adds to its day row (with event_id): what refreshFo compares before / after. */
const FO_ROW_COLS = "event_id, item_id, occurred_at, next_at, to_id, to_person, hub, from_hub";
type FoRow = Record<"event_id" | "item_id" | "occurred_at" | "to_id" | "to_person" | "hub" | "from_hub", string> & { next_at: string | null };

/**
 * The day row changes of replacing check-outs `was` by `now` (the same check-outs recomputed, mostly equal):
 * -1 for the day row of each one gone or changed, +1 for each new or changed one.
 */
function dayRowChanges(was: FoRow[], now: FoRow[]): SpanChange[] {
  const out: SpanChange[] = [];
  const add = (r: FoRow, uses: number) =>
    out.push({ item_id: r.item_id, day: r.occurred_at.slice(0, 10), row: { to_id: r.to_id, to_person: r.to_person, hub: r.hub, from_hub: r.from_hub, uses } });
  const old = new Map(was.map((r) => [r.event_id, r]));
  for (const r of now) {
    const o = old.get(r.event_id);
    if (o) {
      old.delete(r.event_id);
      if ((["item_id", "occurred_at", "next_at", "to_id", "to_person", "hub", "from_hub"] as const).every((c) => o[c] === r[c])) continue;
      add(o, -1);
    }
    add(r, 1);
  }
  for (const o of old.values()) add(o, -1);
  return out;
}

/** An event a save touched (before or after the change): its item and time. */
export interface FoChange {
  item_id: string;
  occurred_at: string;
}

/** The event columns field usage depends on (besides _seq, which a save never changes). */
const FO_EVENT_COLS = ["item_id", "occurred_at", "action", "status_after", "to_id", "to_person", "hub", "from_hub"] as const;
export type FoEventCols = Record<(typeof FO_EVENT_COLS)[number] | "event_id", string>;

/** These events' field-usage columns as stored now (in this transaction). */
export async function eventFoCols(db: Db, eventIds: string[]): Promise<FoEventCols[]> {
  if (!eventIds.length) return [];
  const res = await db.query<FoEventCols>(`select event_id, ${FO_EVENT_COLS.join(", ")} from events where event_id = any($1)`, [eventIds]);
  return res.rows;
}

/**
 * What refreshFo must recompute after a save, from the events' field-usage columns before (`was`) and after
 * (`now`) it: the old and new item / time of every event that is new, gone or changed in one of those columns.
 * Events changed only in other columns (a receipt note, the recorder…) change no check-out, not even the
 * "next movement" of another one, so they are left out: re-saving a big past handover with a new note then
 * recomputes nothing.
 */
export function foChanges(was: FoEventCols[], now: FoEventCols[]): FoChange[] {
  const before = new Map(was.map((r) => [r.event_id, r]));
  const after = new Map(now.map((r) => [r.event_id, r]));
  const out: FoChange[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id);
    const b = after.get(id);
    if (a && b && FO_EVENT_COLS.every((c) => a[c] === b[c])) continue;
    if (a) out.push({ item_id: a.item_id, occurred_at: a.occurred_at });
    if (b) out.push({ item_id: b.item_id, occurred_at: b.occurred_at });
  }
  return out;
}

/**
 * Recompute the FO check-out rows the changed events can affect. Call inside the transaction that writes the
 * events, after the write, with both the old and the new item / time of every changed event.
 */
export async function refreshFo(db: PoolClient, changes: FoChange[]): Promise<void> {
  if (!changes.length) return;
  // The earliest changed time per item, in the database's own text order (the order the lookups use).
  const res = await db.query<{ item_id: string; lo: string }>(
    "select item_id, min(at) as lo from unnest($1::text[], $2::text[]) as x(item_id, at) group by item_id order by item_id",
    [changes.map((c) => String(c.item_id ?? "")), changes.map((c) => String(c.occurred_at ?? ""))],
  );
  const items = res.rows.map((r) => r.item_id);
  const los = res.rows.map((r) => r.lo);
  await lockItems(db, items);
  // The side copies (while a rebuild fills them) the same way: a piece built later recomputes its range anyway.
  let spanChanges: SpanChange[] = [];
  for (const t of await writeTargets(db)) {
    // The rows to recompute: the item's check-outs from lo on (a range of fo_checkouts_item_time_idx), and
    // the one before lo whose next movement is at or after lo, or that is still open. Only the item's last
    // check-out before lo can be that one: an earlier one's next movement is at the latest that later
    // check-out, which is before lo (events before lo are unchanged). So it is found newest-first, limit 1,
    // instead of reading every row of the item (an OR over these conditions read the item's whole history
    // on every save, growing all day).
    const gone = await db.query<FoRow & { before: boolean }>(
      `with gone as (
         delete from ${t.checkouts} f where f.event_id = any(array(
           select f.event_id from unnest($1::text[], $2::text[]) as ch(item_id, lo)
           cross join lateral (select f.event_id from ${t.checkouts} f where f.item_id = ch.item_id and f.occurred_at >= ch.lo) f
           union all
           select p.event_id from unnest($1::text[], $2::text[]) as ch(item_id, lo)
           cross join lateral (
             select f.event_id, f.next_at from ${t.checkouts} f where f.item_id = ch.item_id and f.occurred_at < ch.lo
             order by f.occurred_at desc, f.seq desc limit 1) p
           where p.next_at is null or p.next_at >= ch.lo))
         returning f.*),
       ${DAYS_CTE("days", "gone", -1, t.days)}
       select ${FO_ROW_COLS.split(", ").map((c) => `g.${c}`).join(", ")}, g.occurred_at < ch.lo as before
       from gone g join unnest($1::text[], $2::text[]) as ch(item_id, lo) on ch.item_id = g.item_id
       where (select count(*) from days) >= 0`,
      [items, los],
    );
    // Recomputed: the item's check-out events from lo on (a range of events_fo_checkout_idx), and the row
    // taken away from before lo, looked up by its event id (each in its own part, so neither reads history).
    const made = await db.query<FoRow>(
      COMPUTE_SQL(
        `(select c.* from unnest($1::text[], $2::text[]) as ch(item_id, lo)
          cross join lateral (
            select c.* from events c
            where c.item_id = ch.item_id and c.occurred_at >= ch.lo and c.action = 'check_out' and c.status_after = 'with_fo') c
          union all
          select c.* from events c join unnest($1::text[], $2::text[]) as ch(item_id, lo) on c.item_id = ch.item_id
          where c.event_id = any($3) and c.occurred_at < ch.lo) c`,
        "true",
        t,
        t === LIVE,
      ),
      [items, los, gone.rows.filter((r) => r.before).map((r) => r.event_id)],
    );
    await db.query(`delete from ${t.days} where item_id = any($1) and uses = 0`, [items]);
    // Most recomputed check-outs come out the same: only the day rows of those that did not changed.
    if (t === LIVE) spanChanges = dayRowChanges(gone.rows, made.rows);
  }
  // The spans (of the live day rows) follow those day rows.
  await refreshSpans(db, spanChanges);
}

/**
 * Per-event locks, taken before a save reads the old item / time of events it changes (and before any per-item
 * lock), so two saves of the same event (even one not yet stored) cannot both start from the same old state.
 */
export async function lockEvents(db: PoolClient, eventIds: string[]): Promise<void> {
  if (!eventIds.length) return;
  await db.query(
    `select pg_advisory_xact_lock(${FO_LOCK_CLASS + 1}, h) from (select distinct hashtext(x) as h from unnest($1::text[]) x) s order by h`,
    [[...new Set(eventIds)]],
  );
}

/** Per-item locks (held until the transaction ends), always taken in the same order. */
export async function lockItems(db: PoolClient, itemIds: string[]): Promise<void> {
  if (!itemIds.length) return;
  await db.query(
    `select pg_advisory_xact_lock(${FO_LOCK_CLASS}, h) from (select distinct hashtext(x) as h from unnest($1::text[]) x) s order by h`,
    [[...new Set(itemIds)]],
  );
}

export interface FoStatus {
  ready: boolean;
  builtAt: string;
  rebuilding: { startedAt: string; done: number; total: number } | null;
  lastError: string;
  /** The last daily check of the spans by any server process (null = none finished or failed yet). */
  spansCheck: SpansCheckStatus | null;
}

/** The last check of the spans (FoCheckouts.checkSpans), as the admin page shows it. */
export interface SpansCheckStatus {
  /** When it finished (ISO). */
  at: string;
  checked: number;
  fixed: number;
  /** The first few items fixed. */
  fixedItems: string[];
  /** Why it failed ('' = it finished). */
  error: string;
  /** Checks in a row (up to and including this one) that fixed at least one item: more than 1 points at a bug in saves. */
  fixingRuns: number;
  /** Checks in a row (up to and including this one) that failed. */
  failedRuns: number;
  /**
   * When the check that made a Slack alert due ran (its "at", ISO), while that alert still waits for Slack to take
   * it (fo_spans_check.alert_text, retried until then); '' = no alert owed.
   */
  alertOwedSince: string;
  /** While an alert is owed: why the last try to post it to Slack failed ('' = not tried yet / none owed). */
  alertLastError: string;
  /** While an alert is owed: when that failed try was (ISO; '' = none). */
  alertLastTriedAt: string;
  /** A streak alert was due and no clean check has come since (the next clean one says "back to normal"). */
  announced: boolean;
}

/** What field usage can read right now (see FoCheckouts.use). */
export interface FoReadable {
  /** fo_checkouts matches the events (it may still be in an older day-table layout). */
  checkouts: boolean;
  /** ...and fo_use_days is in the current layout (item_type, open_n, open_s filled): everything is ready. */
  days: boolean;
  /** ...and fo_use_spans (and prev_d) match the day rows, so long ranges of item types can be read from them. */
  spans: boolean;
  /**
   * While a rebuild fills the side copies: they are complete for check-out days >= this ('' = all days), or
   * null when they cannot be read (nothing built yet, or events were changed outside the app since it began).
   */
  nextFrom: string | null;
}

/** Whether the side copies answer a read of check-out days >= `from` (undefined = from the start). */
export function nextCovers(r: FoReadable, from: string | undefined): boolean {
  if (r.nextFrom === null) return false;
  return r.nextFrom === "" || (from !== undefined && from >= r.nextFrom);
}

const SPANS_CHECK_COLS =
  "at, checked, fixed, fixed_items, error, fixing_runs, failed_runs, case when alert_text <> '' then alert_at else '' end as alert_owed_since, " +
  "case when alert_text <> '' then alert_error else '' end as alert_last_error, " +
  "case when alert_text <> '' then alert_tried_at else '' end as alert_last_tried_at, announced";
type SpansCheckRow = {
  at: string;
  checked: number;
  fixed: number;
  fixed_items: string[];
  error: string;
  fixing_runs: number;
  failed_runs: number;
  alert_owed_since: string | null;
  alert_last_error: string | null;
  alert_last_tried_at: string | null;
  announced: boolean;
};
function spansCheckFromRow(r: SpansCheckRow): SpansCheckStatus {
  return {
    at: r.at,
    checked: Number(r.checked),
    fixed: Number(r.fixed),
    fixedItems: r.fixed_items ?? [],
    error: r.error,
    fixingRuns: Number(r.fixing_runs),
    failedRuns: Number(r.failed_runs),
    alertOwedSince: r.alert_owed_since ?? "",
    alertLastError: r.alert_last_error ?? "",
    alertLastTriedAt: r.alert_last_tried_at ?? "",
    announced: Boolean(r.announced),
  };
}

const STATE_SQL = `select gen = built_gen as checkouts, gen = built_gen and days_v2 as days,
  gen = built_gen and days_v2 and spans_gen = gen as spans,
  case when next_gen = gen then next_from end as next_from, built_at from fo_checkouts_state where id = 1`;

/**
 * Whether fo_checkouts can be used, and rebuilding it.
 *
 * A rebuild fills side copies (fo_checkouts_next, fo_use_days_next, created like the live tables) one time
 * range of check-outs at a time (sized to hold saves ~0.2 s), newest first, while every save keeps both the live tables and the side copies up
 * to date. Meanwhile reads keep using the live tables when they still match the events (after a layout change
 * of fo_use_days, through the older reader that adds open check-outs from fo_checkouts), or the side copies
 * for date ranges they already cover (so after the events were changed outside the app, recent ranges are
 * fast again within a few pieces). At the end the side copies replace the live tables in one short
 * transaction (saves held), so the read never falls back to the raw events because of a layout change.
 */
export class FoCheckouts {
  private rebuildRun: Promise<void> | null = null;
  private progress: FoStatus["rebuilding"] = null;
  private lastError = "";
  private skipIfReady = true;
  /** Tests only: awaited after each rebuild piece (so a read can run mid-rebuild). */
  afterPiece: ((done: number, total: number) => Promise<void>) | null = null;
  /**
   * Tests only: awaited at these steps of a rebuild ("swap": inside the swap's transaction, before it commits; "spans": before the spans are filled; "spans piece": after each piece of them), so a test can make one fail there.
   */
  atStep: ((step: string) => Promise<void>) | null = null;
  /** Tests only: every rebuild piece this many events (instead of sized by time), so a few rows make many pieces. */
  pieceSize: number | null = null;
  /** Tests only: items per piece of the spans check (instead of sized by time). */
  spansCheckSize: number | null = null;
  private spansCheckRun: Promise<SpansCheck | null> | null = null;
  private lastSpansCheck = Date.now() - SPANS_CHECK_EVERY_MS + FIRST_SPANS_CHECK_AFTER_MS;
  private spansCheckStatus: SpansCheckStatus | null = null;
  /** The running delivery of an owed spans check alert in this process (deliverSpansCheckAlert); tests await it. */
  spansAlertRun: Promise<boolean> | null = null;
  private lastSpansAlertTry = -Infinity;
  /** The alert (its alert_at) this process posted but could not yet mark delivered: cleared, never posted again. */
  private postedSpansAlertAt = "";
  /**
   * Waits before each further try to mark a posted alert delivered when the first try failed (e.g. a dropped
   * connection). All of them (plus each try's 2s lock_timeout) end well inside SPANS_ALERT_CLAIM, so the posting
   * process clears the alert while its claim still keeps other processes off it. Tests shorten them.
   */
  spansAlertClearWaitsMs: number[] = [1_000, 5_000, 15_000, 30_000, 60_000];

  constructor(private pool: Pool) {}

  private async state(db: Db = this.pool): Promise<FoReadable & { builtAt: string }> {
    const res = await db.query<{ checkouts: boolean; days: boolean; spans: boolean; next_from: string | null; built_at: string }>(STATE_SQL);
    const r = res.rows[0];
    return {
      checkouts: r?.checkouts === true,
      days: r?.days === true,
      spans: r?.spans === true,
      nextFrom: r?.next_from ?? null,
      builtAt: r?.built_at ?? "",
    };
  }

  async ready(): Promise<boolean> {
    return (await this.state()).days;
  }

  /** Tests only: awaited by read() after it chose, before its query (so a swap can be tried in between). */
  afterChoose: (() => Promise<void>) | null = null;
  /** Tests only: told which tables each field usage read used. */
  onRead: ((source: string) => void) | null = null;

  /**
   * Run `fn` with what can be read now, in one transaction holding READ_LOCK shared, so the tables it picks
   * stay the ones the state describes until its query has run (a swap or a fresh start of the side copies
   * waits for it; reads after those see the new state). `fn` returns null to read the raw events instead,
   * which happens after the transaction (it must not hold up a swap). When not ready, a rebuild starts in
   * the background.
   */
  async read<T>(fn: (r: FoReadable, db: PoolClient) => Promise<T | null>): Promise<T | null> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock_shared($1)", [READ_LOCK]);
      let r: FoReadable;
      try {
        r = await this.state(client);
      } catch (err) {
        // e.g. the table is not there yet (schema not applied): work from the events.
        this.lastError = String(err instanceof Error ? err.message : err);
        await client.query("rollback").catch(() => undefined);
        return null;
      }
      // Also when only the spans need filling (e.g. just after the update that added them, or after a swap).
      if (!r.days || !r.spans) void this.rebuild().catch(() => undefined);
      else this.startDueSpansCheck();
      this.startSpansAlertRetry();
      if (this.afterChoose) await this.afterChoose();
      const out = await fn(r, client);
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Called before a read of the live fo_checkouts only (never renamed away: a swap replaces it under the same
   * name, waiting for queries already using it). When not ready, a rebuild starts in the background.
   */
  async use(): Promise<FoReadable> {
    let r: FoReadable;
    try {
      r = await this.state();
    } catch (err) {
      // e.g. the table is not there yet (schema not applied): work from the events.
      this.lastError = String(err instanceof Error ? err.message : err);
      return { checkouts: false, days: false, spans: false, nextFrom: null };
    }
    if (!r.days) void this.rebuild().catch(() => undefined);
    return r;
  }

  /** Whether fo_use_spans (and prev_d) match the day rows, so long field usage ranges can be read from them. */
  async spansReady(): Promise<boolean> {
    const res = await this.pool.query<{ ok: boolean }>(
      "select gen = built_gen and days_v2 and spans_gen = gen as ok from fo_checkouts_state where id = 1",
    );
    return res.rows[0]?.ok === true;
  }

  async status(): Promise<FoStatus> {
    let ready = false;
    let builtAt = "";
    try {
      const st = await this.state();
      ready = st.days;
      builtAt = st.builtAt;
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
    }
    return { ready, builtAt, rebuilding: this.progress, lastError: this.lastError, spansCheck: await this.lastSpansCheckStatus() };
  }

  /** The table no longer matches the events (they were written without updating it): reads stop using it. */
  static async markStale(db: Db): Promise<void> {
    await db.query(
      `insert into fo_checkouts_state (id, gen, built_gen) values (1, 2, 0)
       on conflict (id) do update set gen = fo_checkouts_state.gen + 1`,
    );
  }

  /** Start the daily check of the spans (checkSpans) when it is due and none runs in this process. */
  startDueSpansCheck(now = Date.now()): Promise<SpansCheck | null> | null {
    if (this.spansCheckRun || now - this.lastSpansCheck <= SPANS_CHECK_EVERY_MS) return null;
    this.lastSpansCheck = now;
    const run = this.checkSpans();
    run.catch((err) => console.error("[fo checkouts] check of the spans failed:", err));
    return run;
  }

  /**
   * Compare every item's prev_d and fo_use_spans with the same worked out afresh from its day rows, and rewrite
   * the items that differ. Saves keep the spans by differences only (fo-spans.ts refreshSpans), so a wrong span
   * (a bug, a manual edit of the database) would otherwise stay wrong until a full rebuild.
   *
   * Never holds saves while comparing: each piece of items is compared read-only in one statement (one snapshot,
   * so exact without locks). Only the items that differ are then locked (their per-item locks, as saves take
   * them, a few at a time), compared again and rewritten. Pieces are sized by time (SPANS_CHECK_MS, ~0.15 s) with
   * an equal pause after each, on the connection holding the field usage rebuild lock (so one pool connection, never
   * alongside a rebuild, which fills the spans afresh anyway: then it returns null). One at a time per process.
   */
  checkSpans(): Promise<SpansCheck | null> {
    this.spansCheckRun ??= this.checkSpansNow()
      .then(
        async (out) => {
          // Skipped (a rebuild holds the lock or is due): nothing was checked, so the last result stands.
          if (out) await this.noteSpansCheck(out.checked, out.fixed, "");
          return out;
        },
        async (err) => {
          await this.noteSpansCheck(0, [], String(err instanceof Error ? err.message : err));
          throw err;
        },
      )
      .finally(() => {
        this.spansCheckRun = null;
      });
    return this.spansCheckRun;
  }

  private async checkSpansNow(): Promise<SpansCheck | null> {
    const lock = await this.pool.connect();
    try {
      const got = await lock.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [REBUILD_LOCK]);
      if (!got.rows[0].ok) return null;
      try {
        if (!(await this.state(lock)).spans) return null;
        const started = Date.now();
        const fixed: string[] = [];
        let checked = 0;
        let size = this.spansCheckSize ?? SPANS_CHECK_START;
        for (let after = ""; ; ) {
          const t0 = performance.now();
          const ids = await nextItemIds(lock, after, size);
          if (!ids.length) break;
          after = ids[ids.length - 1];
          // A rebuild asked for in this process goes first (it fills the spans afresh); so does one after events
          // were changed outside the app (the spans are off until then).
          if (this.rebuildRun || !(await this.state(lock)).spans) {
            console.log("[fo checkouts] check of the spans stopped: a rebuild is due");
            return null;
          }
          checked += ids.length;
          const bad = await spansDiffer(lock, ids);
          const ms = performance.now() - t0;
          for (let i = 0; i < bad.length; i += SPANS_FIX_CHUNK) fixed.push(...(await this.fixSpans(lock, bad.slice(i, i + SPANS_FIX_CHUNK))));
          if (this.atStep) await this.atStep("spans check piece");
          if (this.spansCheckSize === null) {
            size = nextPieceSize(size, ms, SPANS_CHECK_MS, 1, 2000);
            // Give way to page loads and saves between pieces.
            await sleep(Math.min(1000, Math.max(20, ms)));
          }
        }
        const out = { checked, fixed, ms: Date.now() - started };
        console.log(
          `[fo checkouts] checked the spans of ${checked} items in ${Math.round(out.ms / 1000)} s: ${
            fixed.length ? `fixed ${fixed.length} (${fixed.slice(0, 10).join(", ")}${fixed.length > 10 ? ", ..." : ""})` : "all matched"
          }`,
        );
        return out;
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [REBUILD_LOCK]).catch(() => undefined);
      }
    } finally {
      lock.release();
    }
  }

  /**
   * Record a finished or failed check in fo_spans_check (so the admin page shows it after a restart, from any
   * process), counting the runs in a row from the stored ones in the same statement. The row is touched by
   * nothing else (no save, no rebuild), so this never holds or waits for saves; lock_timeout still bounds it.
   * Never throws: if the database write fails, the result is kept in this process only (and logged).
   */
  private async noteSpansCheck(checked: number, fixed: string[], error: string): Promise<void> {
    const at = new Date().toISOString();
    const fixedItems = fixed.slice(0, 10);
    try {
      const client = await this.pool.connect();
      try {
        await client.query("begin");
        await client.query("set local lock_timeout = '2s'");
        // Whether a streak alert is outstanding, locked so only one process owes "back to normal" for it.
        const before = await client.query<{ announced: boolean }>("select announced from fo_spans_check where id = 1 for update");
        const wasAnnounced = Boolean(before.rows[0]?.announced);
        const res = await client.query<SpansCheckRow>(
          `insert into fo_spans_check as c (id, at, checked, fixed, fixed_items, error, fixing_runs, failed_runs)
           values (1, $1, $2, $3, $4, $5, case when $5 = '' and $3 > 0 then 1 else 0 end, case when $5 <> '' then 1 else 0 end)
           on conflict (id) do update set at = excluded.at, checked = excluded.checked, fixed = excluded.fixed,
             fixed_items = excluded.fixed_items, error = excluded.error,
             -- A failed check says nothing about fixes: the run of fixing checks carries on through it.
             fixing_runs = case when excluded.error <> '' then c.fixing_runs when excluded.fixed > 0 then c.fixing_runs + 1 else 0 end,
             failed_runs = case when excluded.error <> '' then c.failed_runs + 1 else 0 end
           returning ${SPANS_CHECK_COLS}`,
          [at, checked, fixed.length, fixedItems, error],
        );
        const st = spansCheckFromRow(res.rows[0]);
        // Slack, once per streak of two (fixing or failing) checks in a row; the stored counts make a streak
        // span restarts and processes, and only the one update that reaches 2 owes the alert. It is stored as
        // owed in the same transaction, then delivered (and retried until Slack takes it) by deliverSpansCheckAlert.
        // The first clean check after an announced streak owes one "back to normal" message (after the streak's
        // own alert, should that still be owed).
        const text = spansCheckAlertDue(st, wasAnnounced);
        st.announced = spansStreakAnnounced(st, wasAnnounced);
        if (text) {
          // A "back to normal" message appended to a still-owed alert keeps that alert's last Slack error; a new
          // alert starts with none.
          const appended = !st.error && !st.fixed;
          const owedRes = await client.query<{ alert_error: string; alert_tried_at: string }>(
            `update fo_spans_check set alert_text = case when $3 and alert_text <> '' then alert_text || E'\n' || $1 else $1 end,
               alert_error = case when $3 and alert_text <> '' then alert_error else '' end,
               alert_tried_at = case when $3 and alert_text <> '' then alert_tried_at else '' end,
               alert_at = $2, alert_claimed_at = null where id = 1
             returning alert_error, alert_tried_at`,
            [text, at, appended],
          );
          st.alertOwedSince = at;
          st.alertLastError = owedRes.rows[0]?.alert_error ?? "";
          st.alertLastTriedAt = owedRes.rows[0]?.alert_tried_at ?? "";
        }
        if (st.announced !== Boolean(res.rows[0].announced)) {
          await client.query("update fo_spans_check set announced = $1 where id = 1", [st.announced]);
        }
        await client.query("commit");
        this.spansCheckStatus = st;
        // Every stored check also retries an alert still owed from earlier (e.g. Slack was down then).
        this.startSpansAlertRetry(Date.now(), true);
        return;
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error("[fo checkouts] could not store the result of the spans check (kept in this process only):", err);
    }
    const prev = this.spansCheckStatus;
    this.spansCheckStatus = {
      at,
      checked,
      fixed: fixed.length,
      fixedItems,
      error,
      fixingRuns: error ? (prev?.fixingRuns ?? 0) : fixed.length ? (prev?.fixingRuns ?? 0) + 1 : 0,
      failedRuns: error ? (prev?.failedRuns ?? 0) + 1 : 0,
      // Not stored: the alert (if due) is posted directly below, so only an older stored one can still be owed.
      alertOwedSince: prev?.alertOwedSince ?? "",
      alertLastError: prev?.alertOwedSince ? prev.alertLastError : "",
      alertLastTriedAt: prev?.alertOwedSince ? prev.alertLastTriedAt : "",
      announced: false,
    };
    // Slack, once per streak of two (fixing or failing) checks in a row, and once when a clean check follows it.
    const wasAnnounced = prev?.announced ?? false;
    alertSpansCheck(this.spansCheckStatus, wasAnnounced);
    this.spansCheckStatus.announced = spansStreakAnnounced(this.spansCheckStatus, wasAnnounced);
  }

  /**
   * Retry an owed spans check alert (in the background) when SPANS_ALERT_RETRY_MS has passed since this process
   * last tried, or now when `force` (after each stored check). Called by every read, so the first page load after
   * a start tries at once.
   */
  startSpansAlertRetry(now = Date.now(), force = false): Promise<boolean> | null {
    if (this.spansAlertRun || (!force && now - this.lastSpansAlertTry < SPANS_ALERT_RETRY_MS)) return null;
    this.lastSpansAlertTry = now;
    return this.deliverSpansCheckAlert();
  }

  /**
   * Post the spans check alert owed in fo_spans_check (alert_text), if any, and clear it once Slack took it.
   * Resolves true when this call delivered one. Never throws. One at a time per process; across processes the
   * alert is claimed first (alert_claimed_at), so two never post it together, and a claim left by a process that
   * stopped mid-post runs out after SPANS_ALERT_CLAIM. Only this row is touched (never one saves lock), with a
   * short lock_timeout, so it never holds or waits for saves.
   */
  deliverSpansCheckAlert(): Promise<boolean> {
    this.spansAlertRun ??= this.deliverSpansCheckAlertNow()
      .catch((err) => {
        console.error("[fo checkouts] could not deliver the spans check alert (will retry):", err);
        return false;
      })
      .finally(() => {
        this.spansAlertRun = null;
      });
    return this.spansAlertRun;
  }

  /**
   * Admin page "Dismiss": drop the owed spans check alert made due at `alertAt` (its alert_at), unsent. Only that
   * alert: a newer streak's alert stored meanwhile stays owed. Resolves true when it was still owed and is now
   * dropped. Touches only this row, with a short lock_timeout, so it never holds or waits for saves. A process
   * already posting it (claimed) may still deliver that one message.
   */
  async dismissSpansCheckAlert(alertAt: string): Promise<boolean> {
    if (!alertAt) return false;
    const rows = await this.shortSpansAlertTx(
      "update fo_spans_check set alert_text = '', alert_claimed_at = null, alert_error = '', alert_tried_at = '' where id = 1 and alert_at = $1 and alert_text <> '' returning id",
      [alertAt],
    );
    return rows.length > 0;
  }

  /** One statement on fo_spans_check in its own transaction with a 2s lock_timeout. */
  private async shortSpansAlertTx<R extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<R[]> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '2s'");
      const res = await client.query<R>(sql, params);
      await client.query("commit");
      return res.rows;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async deliverSpansCheckAlertNow(): Promise<boolean> {
    const short = <R extends Record<string, unknown>>(sql: string, params: unknown[]) => this.shortSpansAlertTx<R>(sql, params);
    // An alert this process posted but could not mark delivered: clear it first, whatever its claim (the claim
    // is this process's own until it runs out), so it is gone before another process could take it over.
    if (this.postedSpansAlertAt) {
      const posted = this.postedSpansAlertAt;
      await short(
        "update fo_spans_check set alert_text = '', alert_claimed_at = null, alert_error = '', alert_tried_at = '' where id = 1 and alert_at = $1 and alert_text <> ''",
        [posted],
      );
      // Cleared, or already gone / replaced by a newer streak's alert (which is a different one, owed as usual).
      this.postedSpansAlertAt = "";
    }
    const claimed = await short<{ alert_text: string; alert_at: string }>(
      `update fo_spans_check set alert_claimed_at = now()
       where id = 1 and alert_text <> '' and (alert_claimed_at is null or alert_claimed_at < now() - interval '${SPANS_ALERT_CLAIM}')
       returning alert_text, alert_at`,
      [],
    );
    if (!claimed.length) return false;
    const { alert_text: text, alert_at: alertAt } = claimed[0];
    const clear = () =>
      short("update fo_spans_check set alert_text = '', alert_claimed_at = null, alert_error = '', alert_tried_at = '' where id = 1 and alert_at = $1", [
        alertAt,
      ]);
    try {
      await postSpansCheckAlert(text);
    } catch (err) {
      console.error("[fo checkouts] Could not post the spans check alert to Slack (kept, will retry):", err);
      // Let the next try (this process or another) have it without waiting for the claim to run out, and keep
      // why it failed (and when) for the admin page.
      const why = String(err instanceof Error ? err.message : err).slice(0, 500) || "unknown error";
      await short("update fo_spans_check set alert_claimed_at = null, alert_error = $2, alert_tried_at = $3 where id = 1 and alert_at = $1", [
        alertAt,
        why,
        new Date().toISOString(),
      ]).catch(() => undefined);
      return false;
    }
    // Only this alert: a newer streak's alert stored meanwhile stays owed. Should marking it fail, this process
    // remembers it was posted and tries again a few times within its claim (so no other process can repost it
    // meanwhile); if all fail, the next try of this process clears it before claiming anything.
    // Across processes this is at-least-once, not exactly-once: should the database stay unwritable for the whole
    // claim (SPANS_ALERT_CLAIM), or this process stop right after posting, another process takes the alert over
    // once the claim runs out and posts it again. A rare duplicate message is preferred to a lost alert.
    this.postedSpansAlertAt = alertAt;
    for (let i = 0; ; i++) {
      try {
        await clear();
        this.postedSpansAlertAt = "";
        break;
      } catch (err) {
        const wait = this.spansAlertClearWaitsMs[i];
        console.error(
          `[fo checkouts] posted the spans check alert but could not mark it delivered (${wait === undefined ? "will clear it on the next try" : `retrying in ${wait} ms`}):`,
          err,
        );
        if (wait === undefined) break;
        await sleep(wait);
      }
    }
    return true;
  }

  /** The last check of the spans as stored (any process); this process's own result if it can't be read. */
  private async lastSpansCheckStatus(): Promise<SpansCheckStatus | null> {
    try {
      const res = await this.pool.query<SpansCheckRow>(`select ${SPANS_CHECK_COLS} from fo_spans_check where id = 1`);
      const row = res.rows[0];
      if (!row) return this.spansCheckStatus;
      const stored = spansCheckFromRow(row);
      // A result this process could not store (database write failed) is newer than the stored one.
      return this.spansCheckStatus && this.spansCheckStatus.at > stored.at ? this.spansCheckStatus : stored;
    } catch {
      // e.g. the table is not there yet (schema not applied).
      return this.spansCheckStatus;
    }
  }

  /** Rewrite the spans of those of `ids` that still differ once locked; returns them. */
  private async fixSpans(client: PoolClient, ids: string[]): Promise<string[]> {
    try {
      await client.query("begin");
      await lockItems(client, ids);
      const still = await spansDiffer(client, ids);
      if (still.length) await refreshSpans(client, still.map((item_id) => ({ item_id, day: "" })));
      await client.query("commit");
      return still;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    }
  }

  /** Rebuild every row from the events into the side copies, then swap them in. One at a time per process. */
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

  /** A rebuild, its holds of saves counted (logged when it ends: retries, waits for its turn). */
  private rebuildNow(): Promise<void> {
    const holdStats = new HoldStats();
    return withHoldStats(holdStats, () => this.rebuildCounted(holdStats));
  }

  private async rebuildCounted(holdStats: HoldStats): Promise<void> {
    const lock = await this.pool.connect();
    try {
      await lock.query("select pg_advisory_lock($1)", [REBUILD_LOCK]);
      try {
        const st = await this.pool.query<{ ok: boolean; spans: boolean; gen: number }>(
          "select gen = built_gen and days_v2 as ok, spans_gen = gen as spans, gen from fo_checkouts_state where id = 1",
        );
        if (st.rows[0]?.ok && this.skipIfReady) {
          // The day rows are fine: only the spans may need filling (once, after the update that added them).
          if (!st.rows[0].spans) await this.buildSpans(lock, Number(st.rows[0].gen));
          return;
        }
        await this.pool.query("insert into fo_checkouts_state (id, gen, built_gen) values (1, 1, 0) on conflict (id) do nothing");
        const gen = Number((await this.pool.query<{ gen: number }>("select gen from fo_checkouts_state where id = 1")).rows[0].gen);
        // Pieces are occurred_at ranges [from, to), newest first: the side copies cover [from of the last piece
        // built, ...), so recent ranges (what the dashboard asks for) can be read from them early. They are sized
        // by time, not by day: at 5 lakh events a day one day's check-outs would hold saves for many seconds.
        // Each next bound is found before its piece, outside the hold (an index-only scan of the event times);
        // the bounds are the events' own text, so a time in an odd format still lands in exactly one piece.
        const total = Number((await lock.query<{ n: number }>("select count(*)::int as n from events")).rows[0].n);
        const started = Date.now();
        this.progress = { startedAt: new Date().toISOString(), done: 0, total };
        console.log(`[fo checkouts] rebuilding from ${total} events`);
        await this.startNext(lock, gen);
        let size = this.pieceSize ?? PIECE_START;
        for (let to: string | null = null; ; ) {
          const from = await nextTimeBound(lock, to, size);
          const ms = await this.rebuildPiece(lock, from, to, gen);
          // done === total only after the last piece (afterPiece callers rely on it).
          this.progress.done = from === null ? total : Math.min(total - 1, this.progress.done + size);
          if (this.afterPiece) await this.afterPiece(this.progress.done, total);
          if (from === null) break;
          to = from;
          size = this.pieceSize ?? nextPieceSize(size, ms, PIECE_MS, 100, 200_000);
        }
        // Statistics for the planner before reads use the new tables (it should pick the covering index).
        await this.pool.query(`analyze ${NEXT.checkouts}, ${NEXT.days}`);
        const swapped = await this.swapIn(lock, gen);
        // The swapped-in day rows have no prev_d yet: the spans (off since the swap) are filled again from them.
        if (swapped) await this.buildSpans(lock, gen);
        this.lastError = swapped ? "" : "Events were changed outside the app during the rebuild; it will run again.";
        logHolds("[fo checkouts]", `rebuilt in ${Math.round((Date.now() - started) / 1000)} s${swapped ? "" : " (stale again)"}`, holdStats);
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [REBUILD_LOCK]).catch(() => undefined);
      }
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      console.error("[fo checkouts] rebuild failed:", err);
      throw err;
    } finally {
      lock.release();
      this.skipIfReady = true;
    }
  }

  /**
   * Fill prev_d and fo_use_spans of every item from its day rows, a few items at a time, each piece holding
   * those items' locks (as saves do), so saves of other items carry on and later saves keep them up to date.
   * Marks the spans ready for `gen` unless the events were changed behind the app's back meanwhile.
   */
  private async buildSpans(client: PoolClient, gen: number): Promise<void> {
    if (this.atStep) await this.atStep("spans");
    const started = Date.now();
    const ids = (
      await this.pool.query<{ item_id: string }>(
        "select item_id from fo_use_days union select item_id from fo_use_spans order by 1",
      )
    ).rows.map((r) => r.item_id);
    this.progress = { startedAt: new Date().toISOString(), done: 0, total: ids.length };
    console.log(`[fo checkouts] filling field usage spans of ${ids.length} items`);
    // Pieces sized by time (items have anything from a few to thousands of day rows): about 0.2 s each.
    let size = 50;
    for (let i = 0; i < ids.length; ) {
      const piece = ids.slice(i, i + size);
      const t0 = Date.now();
      try {
        await client.query("begin");
        await lockItems(client, piece);
        await refreshSpans(client, piece.map((item_id) => ({ item_id, day: "" })));
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      }
      i += piece.length;
      this.progress.done = i;
      if (this.atStep) await this.atStep("spans piece");
      const ms = Date.now() - t0;
      const want = Math.round((size * 200) / Math.max(ms, 1));
      size = Math.max(5, Math.min(2000, size * 2, Math.max(Math.floor(size / 2), want)));
    }
    const res = await this.pool.query("update fo_checkouts_state set spans_gen = $1 where id = 1 and gen = $1", [gen]);
    console.log(`[fo checkouts] spans filled in ${Math.round((Date.now() - started) / 1000)} s${res.rowCount ? "" : " (stale again)"}`);
  }

  /**
   * Run `fn` in a transaction that holds saves (events and items locked SHARE, the same order as saves), and
   * with `replaces`, also reads that chose tables (READ_LOCK, see FoCheckouts.read). Runs on `client`, the
   * connection holding the rebuild lock, so a rebuild uses one pool connection (rebuild-locks.ts).
   */
  private async held<T>(client: PoolClient, fn: (client: PoolClient) => Promise<T>, replaces = false): Promise<T> {
    return holdingSaves(client, async (c) => {
      if (replaces) await c.query("select pg_advisory_xact_lock($1)", [READ_LOCK]);
      return fn(c);
    });
  }

  /** Fresh, empty side copies (any left by an interrupted rebuild are dropped); saves start keeping them. */
  private async startNext(lock: PoolClient, gen: number): Promise<void> {
    await this.held(lock, async (client) => {
      for (const [live, next] of [[LIVE.checkouts, NEXT.checkouts], [LIVE.days, NEXT.days]]) {
        await client.query(`drop table if exists ${next}`);
        await client.query(`create table ${next} (like ${live} including all)`);
      }
      await client.query("update fo_checkouts_state set next_gen = $1, next_from = null where id = 1", [gen]);
    }, true);
  }

  /**
   * Recompute the side copies' rows of check-outs whose occurred_at is in [from, to) (text bounds; null =
   * open), holding saves. Returns how long the work took once saves were held (ms), which sizes the next piece.
   */
  private async rebuildPiece(lock: PoolClient, from: string | null, to: string | null, gen: number): Promise<number> {
    return this.held(lock, async (client) => {
      const held = performance.now();
      const params: string[] = [];
      const cond = (a: string) => {
        const c: string[] = [];
        if (from !== null) c.push(`${a}.occurred_at >= $1`);
        if (to !== null) c.push(`${a}.occurred_at < $${from !== null ? 2 : 1}`);
        return c.length ? c.join(" and ") : "true";
      };
      if (from !== null) params.push(from);
      if (to !== null) params.push(to);
      // Rows a save already put in this range (it keeps the side copies too) are recomputed with the rest:
      // taken away from the day rows (a piece may cover part of a day, whose rows other pieces and saves add
      // to), then added again by the recompute.
      await client.query(
        `with gone as (delete from ${NEXT.checkouts} f where ${cond("f")} returning f.*),
         ${DAYS_CTE("days", "gone", -1, NEXT.days)}
         select count(*) from days`,
        params,
      );
      await client.query(COMPUTE_SQL("events c", cond("c"), NEXT), params);
      // Day rows left with no check-outs (only those of this piece's days can be).
      const dayCond: string[] = [];
      if (from !== null) dayCond.push("f.day >= substr($1, 1, 10)");
      if (to !== null) dayCond.push(`f.day <= substr($${from !== null ? 2 : 1}, 1, 10)`);
      dayCond.push("f.uses = 0");
      await client.query(`delete from ${NEXT.days} f where ${dayCond.join(" and ")}`, params);
      // Everything from this piece's start on is now built (pieces go newest first).
      await client.query("update fo_checkouts_state set next_from = $1 where id = 1 and next_gen = $2", [from ?? "", gen]);
      return performance.now() - held;
    });
  }

  /**
   * The side copies become the live tables (the old ones are dropped), with the live tables' index names, in
   * one transaction holding saves. False (and the side copies dropped) when events were changed outside the
   * app since the rebuild began: it has to run again.
   */
  private async swapIn(lock: PoolClient, gen: number): Promise<boolean> {
    return this.held(lock, async (client) => {
      const cur = await client.query<{ gen: number }>("select gen from fo_checkouts_state where id = 1 for update");
      if (Number(cur.rows[0]?.gen) !== gen) {
        await client.query(`drop table if exists ${NEXT.checkouts}, ${NEXT.days}`);
        await client.query("update fo_checkouts_state set next_gen = 0, next_from = null where id = 1");
        return false;
      }
      await client.query(`lock table ${LIVE.checkouts}, ${LIVE.days}, ${NEXT.checkouts}, ${NEXT.days} in access exclusive mode`);
      await swapTable(client, LIVE.checkouts, NEXT.checkouts);
      await swapTable(client, LIVE.days, NEXT.days);
      if (this.atStep) await this.atStep("swap");
      await client.query(
        // The new day rows have no prev_d yet: span reads stay off until buildSpans has filled them.
        "update fo_checkouts_state set built_gen = $1, built_at = $2, days_v2 = true, spans_gen = 0, next_gen = 0, next_from = null where id = 1",
        [gen, new Date().toISOString()],
      );
      return true;
    }, true);
  }
}

/**
 * Drop table `live` and rename `next` to it, renaming each of next's indexes (and so the primary key
 * constraint) to the name of the live index with the same definition, so the schema stays exactly as
 * db/schema.sql creates it (its "create index if not exists" finds them by name).
 */
async function swapTable(client: PoolClient, live: string, next: string): Promise<void> {
  const indexes = async (table: string) =>
    (
      await client.query<{ name: string; def: string }>(
        `select c.relname as name, pg_get_indexdef(i.indexrelid) as def
         from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass`,
        [table],
      )
    ).rows;
  // The definition without the index and table names: "CREATE [UNIQUE ]INDEX name ON table USING ...".
  const shape = (def: string) => def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, "$1");
  const names = new Map((await indexes(live)).map((ix) => [shape(ix.def), ix.name]));
  const fresh = await indexes(next);
  const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
  await client.query(`drop table ${live}`);
  await client.query(`alter table ${next} rename to ${live}`);
  for (const ix of fresh) {
    const name = names.get(shape(ix.def));
    if (name && name !== ix.name) await client.query(`alter index ${ident(ix.name)} rename to ${ident(name)}`);
  }
}
