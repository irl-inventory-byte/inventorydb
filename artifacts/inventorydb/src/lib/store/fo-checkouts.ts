import type { Pool, PoolClient } from "pg";
import { typeSql } from "./event-totals";
import { refreshSpans } from "./fo-spans";
import { HoldStats, holdingSaves, logHolds, withHoldStats } from "./hold-saves";
import { REBUILD_LOCKS, nextPieceSize } from "./rebuild-locks";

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
const COMPUTE_SQL = (from: string, cond: string, t: FoTables) => `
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
  select count(*) from days`;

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
  const spanDays: { item_id: string; day: string }[] = [];
  for (const t of await writeTargets(db)) {
    const gone = await db.query<{ event_id: string; item_id: string; occurred_at: string; before: boolean }>(
      `with gone as (
         delete from ${t.checkouts} f using unnest($1::text[], $2::text[]) as ch(item_id, lo)
         where f.item_id = ch.item_id and (f.occurred_at >= ch.lo or f.next_at is null or f.next_at >= ch.lo)
         returning f.*, f.occurred_at < ch.lo as before),
       ${DAYS_CTE("days", "gone", -1, t.days)}
       select event_id, item_id, occurred_at, before from gone where (select count(*) from days) >= 0`,
      [items, los],
    );
    await db.query(
      COMPUTE_SQL(
        "events c join unnest($1::text[], $2::text[]) as ch(item_id, lo) on c.item_id = ch.item_id",
        "c.occurred_at >= ch.lo or c.event_id = any($3)",
        t,
      ),
      [items, los, gone.rows.map((r) => r.event_id)],
    );
    await db.query(`delete from ${t.days} where item_id = any($1) and uses = 0`, [items]);
    if (t === LIVE) for (const r of gone.rows) if (r.before) spanDays.push({ item_id: r.item_id, day: r.occurred_at });
  }
  // Day rows changed only at the changed times and at check-outs whose next movement changed: the item's
  // last one before a changed time, which is either between the changed times or before the first one (then
  // among the rows taken away from before it). The spans (of the live day rows) follow over those days.
  await refreshSpans(db, [
    ...changes.map((c) => ({ item_id: String(c.item_id ?? ""), day: String(c.occurred_at ?? "") })),
    ...spanDays,
  ]);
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
    return { ready, builtAt, rebuilding: this.progress, lastError: this.lastError };
  }

  /** The table no longer matches the events (they were written without updating it): reads stop using it. */
  static async markStale(db: Db): Promise<void> {
    await db.query(
      `insert into fo_checkouts_state (id, gen, built_gen) values (1, 2, 0)
       on conflict (id) do update set gen = fo_checkouts_state.gen + 1`,
    );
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
