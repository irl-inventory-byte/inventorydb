import type { Pool, PoolClient } from "pg";

/**
 * Running totals of the events table, so pages can count movements without reading millions of rows.
 *
 * Two tables (db/schema.sql) hold how many events there are per IST hour and per combination of the columns
 * pages count by: `event_totals` with every countable column, and the much smaller `event_totals_hubs`
 * without the people columns (recorded_by is kept in lower case). The app keeps them up to date itself, in the same transaction as every write
 * to events (and to an item's type, which totals are also split by); there are no database triggers, since
 * Publish drops them.
 *
 * `event_totals_state` says whether the totals can be trusted: anything that writes events behind the app's
 * back (the Supabase copy in move.ts) bumps `gen`, and until a rebuild finishes for that gen, pages count the
 * events directly (correct, just slow). A rebuild goes one day of history at a time; each day briefly holds
 * saves (a few seconds at 5 lakh events a day) so no save is counted twice or missed.
 *
 * Locking: every save locks events and items (ROW EXCLUSIVE, see PostgresBackend.tx) before touching the
 * totals, and every recount locks them (SHARE) the same way, so they queue instead of deadlocking. Recounts
 * (full rebuilds and the hourly repairs of checkRecent) also take one advisory lock, so only one recount runs
 * at a time across server processes: two overlapping recounts could otherwise add the same events twice.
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

/** Smallest first: a count uses the first table that has every column it needs. */
export const TOTAL_TABLES: { table: string; cols: readonly TotalCol[] }[] = [
  { table: "event_totals_hubs", cols: ["action", "status_after", "hub", "from_hub", "item_type"] },
  { table: "event_totals", cols: TOTAL_COLS },
];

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
 * from both totals tables. Call it inside the transaction that writes those events: after inserting them,
 * or before deleting them; around an update, take away before and add after.
 */
export async function applyTotals(db: Db, cond: string, params: unknown[], sign: 1 | -1): Promise<void> {
  const fine = TOTAL_COLS.map((c) => `${SOURCE[c]} as ${c}`).join(", ");
  const groupAll = TOTAL_COLS.map((_, i) => i + 2).join(", ");
  const statements = TOTAL_TABLES.map(({ table, cols }) => {
    const list = ["hour", ...cols].join(", ");
    return `${table} as (
      insert into ${table} as t (${list}, n)
      select ${list}, sum(n) from agg group by ${list} order by ${list}
      on conflict (${list}) do update set n = t.n + excluded.n
      returning 1)`;
  });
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

export interface TotalsStatus {
  ready: boolean;
  builtAt: string;
  /** a rebuild running in this server process */
  rebuilding: { startedAt: string; done: number; total: number } | null;
  lastError: string;
  lastRepair: string;
}

const LOCK_KEY = 815_204_771; // advisory lock: one rebuild at a time, across server processes
const CHECK_EVERY_MS = 10 * 60_000;

/** Whether the totals are usable, rebuilding them, and a regular check of the last two days. */
export class EventTotals {
  private rebuildRun: Promise<void> | null = null;
  private progress: TotalsStatus["rebuilding"] = null;
  private lastError = "";
  private lastRepair = "";
  private lastCheck = 0;
  private checking = false;
  /** An automatic rebuild that waited for another process's rebuild has nothing left to do. */
  private skipIfReady = true;

  constructor(private pool: Pool) {}

  /** True when the totals match the events (no unbuilt change since the last rebuild). */
  async ready(): Promise<boolean> {
    const res = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from event_totals_state where id = 1");
    return res.rows[0]?.ok === true;
  }

  /**
   * Called before each count: when the totals are not ready, a rebuild starts in the background and false is
   * returned (count the events directly). Every 10 minutes the last two days are also checked.
   */
  async usable(): Promise<boolean> {
    let ok = false;
    try {
      ok = await this.ready();
    } catch (err) {
      // e.g. the tables are not there yet (schema not applied): count the events directly.
      this.lastError = String(err instanceof Error ? err.message : err);
      return false;
    }
    if (!ok) {
      void this.rebuild().catch(() => undefined);
      return false;
    }
    if (Date.now() - this.lastCheck > CHECK_EVERY_MS) {
      this.lastCheck = Date.now();
      void this.checkRecent().catch((err) => console.error("[event totals] check failed:", err));
    }
    return true;
  }

  async status(): Promise<TotalsStatus> {
    let ready = false;
    let builtAt = "";
    try {
      const res = await this.pool.query<{ ok: boolean; built_at: string }>(
        "select gen = built_gen as ok, built_at from event_totals_state where id = 1",
      );
      ready = res.rows[0]?.ok === true;
      builtAt = res.rows[0]?.built_at ?? "";
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
    }
    return { ready, builtAt, rebuilding: this.progress, lastError: this.lastError, lastRepair: this.lastRepair };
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
  private async withRecountLock(wait: boolean, fn: () => Promise<void>): Promise<boolean> {
    const lock = await this.pool.connect();
    try {
      if (wait) await lock.query("select pg_advisory_lock($1)", [LOCK_KEY]);
      else {
        const got = await lock.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [LOCK_KEY]);
        if (!got.rows[0].ok) return false;
      }
      try {
        await fn();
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
      await this.withRecountLock(true, async () => {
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
          await this.rebuildPiece(from, to);
          this.progress.done++;
        }
        const res = await this.pool.query(
          "update event_totals_state set built_gen = $1, built_at = $2 where id = 1 and gen = $1",
          [gen, new Date().toISOString()],
        );
        this.lastError = res.rowCount ? "" : "Events were changed outside the app during the rebuild; it will run again.";
        console.log(`[event totals] rebuilt in ${Math.round((Date.now() - started) / 1000)} s${res.rowCount ? "" : " (stale again)"}`);
      });
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      console.error("[event totals] rebuild failed:", err);
      throw err;
    } finally {
      this.skipIfReady = true;
    }
  }

  /**
   * Recount the totals of events whose occurred_at is in [from, to) (text bounds; null = open). Saves wait
   * meanwhile: events and items are locked against writes, so no save lands half in the old totals.
   */
  private async rebuildPiece(from: string | null, to: string | null): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("lock table events, items in share mode");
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
      for (const { table } of TOTAL_TABLES) await client.query(`delete from ${table} where ${where(hourCond)}`, params);
      await applyTotals(client, where(eventCond), params, 1);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Compare the totals of the last two days with the events, hour by hour, in one statement (one snapshot,
   * so a save in progress cannot make a false difference), and recount any hour that differs.
   */
  async checkRecent(): Promise<string[]> {
    if (this.checking || this.rebuildRun) return [];
    this.checking = true;
    let hours: string[] = [];
    try {
      // Skipped when a rebuild (or another repair) is running anywhere: it recounts everything anyway.
      await this.withRecountLock(false, async () => {
        hours = await this.repairRecent();
      });
      return hours;
    } finally {
      this.checking = false;
    }
  }

  private async repairRecent(): Promise<string[]> {
    const since = new Date(Date.now() + IST_MS - 2 * 86_400_000).toISOString().slice(0, 13);
    const res = await this.pool.query<{ hour: string }>(
      `with ev as (select substr(occurred_at, 1, 13) as hour, count(*)::bigint as n from events where occurred_at >= $1 group by 1),
            a as (select hour, sum(n)::bigint as n from event_totals_hubs where hour >= $1 group by 1),
            b as (select hour, sum(n)::bigint as n from event_totals where hour >= $1 group by 1)
       select coalesce(ev.hour, a.hour, b.hour) as hour
       from ev full join a on a.hour = ev.hour full join b on b.hour = coalesce(ev.hour, a.hour)
       where coalesce(ev.n, 0) <> coalesce(a.n, 0) or coalesce(ev.n, 0) <> coalesce(b.n, 0)`,
      [since],
    );
    // Only whole hours can be recounted on their own (a time in another format waits for a full rebuild).
    const hours = res.rows.map((r) => r.hour).filter((h) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(h)).sort();
    for (const h of hours) await this.rebuildPiece(h, addHours(h, 1));
    if (hours.length) {
      this.lastRepair = `${new Date().toISOString()}: recounted ${hours.join(", ")}`;
      console.warn(`[event totals] recounted hours that did not match: ${hours.join(", ")}`);
    }
    return hours;
  }
}

function nextDay(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}
