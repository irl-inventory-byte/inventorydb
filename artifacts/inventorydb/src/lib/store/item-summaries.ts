import type { Pool, PoolClient } from "pg";
import { TABS } from "../schema";
import type { EventFilter, LatestOptions } from "./backend";
import { REBUILD_LOCKS } from "./rebuild-locks";
import { boardAdded, recomputeBoard } from "./rig-board";

/**
 * Per-item summaries of the events, so pages read each item's newest event (and the rig leaderboard) from a
 * small table instead of looking through millions of events (5 lakh a day expected).
 *
 * - item_latest: a copy of each item's newest (or oldest) event of each LATEST_KINDS kind;
 * - item_person_latest: a copy of each item's newest event (by time) per person it involved (from_id or to_id),
 *   so a people-filtered read never looks events up (thousands of random reads at 15M events);
 * - rig_board / rig_board_state: the field leaderboard per rig (rig-board.ts).
 *
 * Like the event totals (event-totals.ts) these are plain tables the app keeps up to date itself, in the same
 * transaction as every write to events, items or qc_checks; there are no database triggers (Publish drops
 * them). `item_summary_state` says whether they can be trusted: anything that writes behind the app's back
 * (the Supabase copy in move.ts) bumps `gen`, and until a rebuild finishes for that gen, pages read the
 * events directly (correct, just slow). A rebuild goes a few items at a time and does not hold other saves:
 * it takes the same per-item locks as a save (see below), so only saves on the items being recounted wait.
 *
 * Concurrency: new events only ever replace a summary row when they are newer (insert … on conflict … where),
 * so two saves on one item in either order end with the newest; rows are written in item order. An edit that
 * moves events in their items' histories updates the rows step by step (latestEventsChanged); a recount of an
 * item (a delete, a rebuild) deletes its rows and writes them again the same way. Every save takes its
 * items' locks after writing the events and before touching the summaries, and a recount takes them before
 * reading the events, so a recount either sees a save's events or runs before that save updates the summaries.
 */

type Db = Pool | PoolClient;

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const COLS = TABS.events.map(ident);

/** The kinds of "newest / oldest event" kept per item. Statuses are constants (they are written into SQL). */
export interface LatestKind {
  kind: string;
  by: "seq" | "time";
  first: boolean;
  statuses?: readonly string[];
}
export const LATEST_KINDS: readonly LatestKind[] = [
  { kind: "seq", by: "seq", first: false },
  { kind: "time", by: "time", first: false },
  { kind: "first_time", by: "time", first: true },
  // rig metrics: when each rig was last received by the hardware team, and its last hardware status
  { kind: "hw_seq", by: "seq", first: false, statuses: ["with_hardware"] },
  { kind: "hw_time", by: "time", first: false, statuses: ["pending_hardware", "with_hardware"] },
];

/**
 * Which summary answers latestPerItem(f, opts), if any: a kind, or the per-person table (newest by time with
 * a people filter). The item-type and item-id parts of a query are applied on top when reading.
 */
export function summaryFor(f: EventFilter, opts: LatestOptions): { kind: LatestKind } | { people: string[] } | null {
  const keys = (Object.keys(f) as (keyof EventFilter)[]).filter((k) => f[k] !== undefined && k !== "itemTypes");
  if (keys.length === 0) {
    const kind = LATEST_KINDS.find((k) => !k.statuses && k.by === opts.by && k.first === !!opts.first);
    return kind ? { kind } : null;
  }
  if (keys.length !== 1) return null;
  if (keys[0] === "statuses") {
    const want = [...new Set(f.statuses)].sort().join("\u0001");
    const kind = LATEST_KINDS.find(
      (k) => k.statuses && [...k.statuses].sort().join("\u0001") === want && k.by === opts.by && k.first === !!opts.first,
    );
    return kind ? { kind } : null;
  }
  if (keys[0] === "people" && opts.by === "time" && !opts.first && !f.people!.includes("")) return { people: [...new Set(f.people)] };
  return null;
}

const dir = (k: LatestKind) => (k.first ? "asc" : "desc");
const orderSql = (k: LatestKind) => (k.by === "seq" ? `e._seq ${dir(k)}` : `e.occurred_at ${dir(k)}, e._seq ${dir(k)}`);
const condSql = (k: LatestKind) => (k.statuses ? `e.status_after in (${k.statuses.map((s) => `'${s}'`).join(", ")})` : "true");
/** The new row replaces the kept one only when it is newer (older, for a "first" kind), as latestPerItem orders. */
const betterSql = (k: LatestKind) => {
  const op = k.first ? "<" : ">";
  return k.by === "seq" ? `excluded._seq ${op} t._seq` : `(excluded.occurred_at, excluded._seq) ${op} (t.occurred_at, t._seq)`;
};

/**
 * Fold the events matching `cond` (on events `e`) into item_latest and item_person_latest: each one replaces
 * a kept row only when it is newer. Call it in the transaction that inserted them. item_person_latest.n counts
 * the item's events involving the person (an event from and to the same person once); folded events add to it.
 */
async function foldLatest(db: Db, cond: string, params: unknown[]): Promise<void> {
  const cols = COLS.join(", ");
  const ecols = COLS.map((c) => `e.${c}`).join(", ");
  const set = ["_seq", ...COLS.filter((c) => c !== '"item_id"')].map((c) => `${c} = excluded.${c}`).join(", ");
  const kinds = LATEST_KINDS.map(
    (k, i) => `k${i} as (
      insert into item_latest as t (kind, _seq, ${cols})
      select distinct on (e.item_id) '${k.kind}', e._seq, ${ecols} from ev e where ${condSql(k)}
      order by e.item_id, ${orderSql(k)}
      on conflict (kind, item_id) do update set ${set} where ${betterSql(k)}
      returning 1)`,
  );
  // The count always adds up; the copy is replaced only by a newer event.
  const newer = "(excluded.occurred_at, excluded._seq) > (t.occurred_at, t._seq)";
  const personSet = [
    "n = t.n + excluded.n",
    ...["_seq", ...COLS.filter((c) => c !== '"item_id"')].map((c) => `${c} = case when ${newer} then excluded.${c} else t.${c} end`),
  ].join(", ");
  await db.query(
    `with ev as materialized (select e._seq, ${ecols} from events e where ${cond}),
     ${kinds.join(",\n     ")},
     p as (
       insert into item_person_latest as t (person_id, n, _seq, ${cols})
       select distinct on (e.item_id, e.person) e.person, count(*) over (partition by e.item_id, e.person), e._seq, ${ecols}
       from (select e.*, e.from_id as person from ev e where e.from_id <> ''
             union all
             select e.*, e.to_id from ev e where e.to_id <> '' and e.to_id <> e.from_id) e
       order by e.item_id, e.person, e.occurred_at desc, e._seq desc
       on conflict (item_id, person_id) do update set ${personSet}
       returning 1)
     select 1`,
    params,
  );
}

/** Work these items' newest-event rows out again from their events (all of them: a rebuild, a delete). */
async function recomputeLatest(db: Db, itemIds: string[]): Promise<void> {
  await db.query("delete from item_latest where item_id = any($1)", [itemIds]);
  await db.query("delete from item_person_latest where item_id = any($1)", [itemIds]);
  await foldLatest(db, "e.item_id = any($1)", [itemIds]);
}

const personsOf = (e: { from_id: string; to_id: string }) => [...new Set([e.from_id, e.to_id])].filter(Boolean);

/**
 * Events whose summary keys changed (item, time, status, people) or that were deleted: `was` holds their keys
 * before the change. Updates the newest-event rows without reading every event of their items (a big handover
 * given to another FO used to re-read the whole history of ~145 items, 30–80 s at 15M events, holding their
 * item locks):
 * - a kept row that is not one of these events stays right unless a new version beats it, so the events'
 *   current versions are folded in as new ones;
 * - a kept row that is one of them is looked up again, newest (oldest) first with limit 1 on the item's
 *   (item_id, _seq) / (item_id, occurred_at, _seq) index: usually the edited event itself, the first row read;
 * - per person, n (the item's events involving them) tells whether any is left without looking: the old
 *   versions are taken off it, and rows left at 0 are deleted rather than searched for.
 * Call with the events' items locked.
 */
async function latestEventsChanged(db: Db, was: EventKeys[]): Promise<void> {
  if (!was.length) return;
  const ids = was.map((r) => r.event_id);
  const oldItems = [...new Set(was.map((r) => r.item_id))];
  // Which kept rows are copies of these events (as they were), found before anything changes.
  const keptLatest = await db.query<{ kind: string; item_id: string }>(
    "select kind, item_id from item_latest where kind = any($1) and item_id = any($2) and event_id = any($3)",
    [LATEST_KINDS.map((k) => k.kind), oldItems, ids],
  );
  const keptPerson = await db.query<{ item_id: string; person_id: string }>(
    "select item_id, person_id from item_person_latest where item_id = any($1) and event_id = any($2)",
    [oldItems, ids],
  );
  // Take the old versions off the per-person counts; drop the pairs with no event left.
  const off = new Map<string, number>();
  for (const r of was) for (const p of personsOf(r)) off.set(`${r.item_id}\u0001${p}`, (off.get(`${r.item_id}\u0001${p}`) ?? 0) + 1);
  if (off.size) {
    const keys = [...off.keys()].sort();
    const params = [keys.map((k) => k.split("\u0001")[0]), keys.map((k) => k.split("\u0001")[1])];
    await db.query(
      `update item_person_latest t set n = t.n - u.c
       from unnest($1::text[], $2::text[], $3::int[]) u(item_id, person_id, c)
       where t.item_id = u.item_id and t.person_id = u.person_id`,
      [...params, keys.map((k) => off.get(k))],
    );
    // A second statement: one statement's sub-statements can't change a row twice (a delete would see the old n).
    await db.query(
      `delete from item_person_latest t using unnest($1::text[], $2::text[]) u(item_id, person_id)
       where t.item_id = u.item_id and t.person_id = u.person_id and t.n <= 0`,
      params,
    );
  }
  // The current versions, as if new (adds them to the counts; replaces kept rows they beat).
  await foldLatest(db, "e.event_id = any($1)", [ids]);

  const cols = COLS.join(", ");
  const xcols = COLS.map((c) => `x.${c}`).join(", ");
  const ecols = COLS.map((c) => `e.${c}`).join(", ");
  const byKind = new Map<string, string[]>();
  for (const r of keptLatest.rows) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r.item_id]);
  for (const k of LATEST_KINDS) {
    const items = byKind.get(k.kind);
    if (!items?.length) continue;
    const set = ["_seq", ...COLS.filter((c) => c !== '"item_id"')].map((c) => `${c} = excluded.${c}`).join(", ");
    await db.query(
      `with x as materialized (
         select i.id, l._seq, ${COLS.filter((c) => c !== '"item_id"').map((c) => `l.${c}`).join(", ")}, i.id as item_id
         from unnest($1::text[]) i(id)
         left join lateral (select e._seq, ${ecols} from events e where e.item_id = i.id and ${condSql(k)}
                            order by ${orderSql(k)} limit 1) l on true),
       d as (delete from item_latest t using x where t.kind = '${k.kind}' and t.item_id = x.id and x._seq is null returning 1),
       u as (insert into item_latest as t (kind, _seq, ${cols})
             select '${k.kind}', x._seq, ${xcols} from x where x._seq is not null order by x.id
             on conflict (kind, item_id) do update set ${set}
             returning 1)
       select 1`,
      [[...new Set(items)].sort()],
    );
  }
  // Per person: the kept copies of these events that are still there (n > 0, so a match exists).
  if (keptPerson.rows.length) {
    const pairs = keptPerson.rows.sort((a, b) => (a.item_id + "\u0001" + a.person_id < b.item_id + "\u0001" + b.person_id ? -1 : 1));
    const set = ["_seq", ...COLS.filter((c) => c !== '"item_id"')].map((c) => `${c} = x.${c}`).join(", ");
    await db.query(
      `with x as materialized (
         select p.item_id as pid, p.person_id as pp, l.*
         from unnest($1::text[], $2::text[]) p(item_id, person_id)
         join item_person_latest t on t.item_id = p.item_id and t.person_id = p.person_id
         cross join lateral (select e._seq, ${ecols} from events e
                             where e.item_id = p.item_id and (e.from_id = p.person_id or e.to_id = p.person_id)
                             order by e.occurred_at desc, e._seq desc limit 1) l)
       update item_person_latest t set ${set} from x where t.item_id = x.pid and t.person_id = x.pp`,
      [pairs.map((r) => r.item_id), pairs.map((r) => r.person_id)],
    );
  }
}

/** The event columns the summaries depend on (besides the copy kept in item_latest). */
const KEY_COLS = ["item_id", "occurred_at", "action", "status_after", "from_id", "to_id"] as const;
export type EventKeys = Record<(typeof KEY_COLS)[number] | "event_id", string>;

/** These events' summary-relevant columns, as they are now (call before changing or deleting them). */
export async function eventKeys(db: Db, eventIds: string[]): Promise<EventKeys[]> {
  const res = await db.query(`select event_id, ${KEY_COLS.join(", ")} from events where event_id = any($1)`, [eventIds]);
  return res.rows as EventKeys[];
}

/**
 * Saves that touch the same items take turns updating their summaries: a lock per item (held to the end of
 * the transaction), taken in one fixed order so two saves never wait for each other in a circle.
 */
async function lockItems(db: Db, itemIds: string[]): Promise<void> {
  const ids = [...new Set(itemIds.filter(Boolean))];
  if (!ids.length) return;
  await db.query(
    `select pg_advisory_xact_lock(${ITEM_LOCK_SPACE}, h)
     from (select distinct hashtext(x) as h from unnest($1::text[]) x order by 1 offset 0) s`,
    [ids],
  );
}
const ITEM_LOCK_SPACE = 815_204;
const CHECK_LOCK_SPACE = 815_205;

/**
 * Saves of the same QC results take turns, from before they read a result's current item (so two saves that
 * move or delete one result cannot both start from the same old item). Taken before any item lock.
 */
export async function lockChecks(db: Db, checkIds: string[]): Promise<void> {
  const ids = [...new Set(checkIds.filter(Boolean))];
  if (!ids.length) return;
  await db.query(
    `select pg_advisory_xact_lock(${CHECK_LOCK_SPACE}, h)
     from (select distinct hashtext(x) as h from unnest($1::text[]) x order by 1 offset 0) s`,
    [ids],
  );
}

/** Keeping the summaries in step with writes; each call runs inside the write's transaction. */
export const summaries = {
  /** New events were inserted. */
  async eventsAdded(db: Db, eventIds: string[]): Promise<void> {
    if (!eventIds.length) return;
    const items = await db.query<{ item_id: string }>("select distinct item_id from events where event_id = any($1)", [eventIds]);
    await lockItems(db, items.rows.map((r) => r.item_id));
    await foldLatest(db, "e.event_id = any($1)", [eventIds]);
    await boardAdded(db, { eventIds });
  },

  /**
   * Events were inserted or updated; `before` holds the ones that already existed (eventKeys, read before
   * the write). New ones are folded in; an edit that moved an event in an item's history recounts the items.
   */
  async eventsWritten(db: Db, eventIds: string[], before: EventKeys[]): Promise<void> {
    const old = new Map(before.map((r) => [r.event_id, r]));
    if (!old.size) return this.eventsAdded(db, eventIds);
    // Every item involved is locked at once (the locks are taken in one order), then each part is done.
    const now = new Map((await eventKeys(db, eventIds)).map((r) => [r.event_id, r]));
    await lockItems(db, [...before.map((r) => r.item_id), ...[...now.values()].map((r) => r.item_id)]);
    await this.eventsAdded(db, eventIds.filter((id) => !old.has(id)));
    const redo = new Set<string>();
    const changed: EventKeys[] = [];
    const copies: string[] = [];
    for (const [id, was] of old) {
      const is = now.get(id);
      if (!is || KEY_COLS.some((c) => was[c] !== is[c])) {
        changed.push(was);
        redo.add(was.item_id);
        if (is) redo.add(is.item_id);
      } else copies.push(id);
    }
    // Only other columns changed (a receipt note, a hub…): refresh the kept copies of those events.
    if (copies.length) {
      const set = COLS.map((c) => `${c} = e.${c}`).join(", ");
      await db.query(`update item_latest t set ${set} from events e where e.event_id = any($1) and t.event_id = e.event_id`, [copies]);
      await db.query(
        `update item_person_latest t set ${set} from events e
         where e.event_id = any($1) and t.item_id = e.item_id and t.event_id = e.event_id`,
        [copies],
      );
    }
    // Moved in their items' histories: the newest-event rows step by step, the rigs' leaderboard replayed.
    await latestEventsChanged(db, changed);
    await recomputeBoard(db, [...redo].filter(Boolean).sort());
  },

  /** These items' histories changed in other ways (events deleted, edited): recount them. */
  async itemsChanged(db: Db, itemIds: string[]): Promise<void> {
    const ids = [...new Set(itemIds.filter(Boolean))].sort();
    if (!ids.length) return;
    await lockItems(db, ids);
    await recomputeLatest(db, ids);
    await recomputeBoard(db, ids);
  },

  /** These items became or stopped being rigs (or were added / removed). */
  async typesChanged(db: Db, itemIds: string[]): Promise<void> {
    await lockItems(db, itemIds);
    await recomputeBoard(db, itemIds);
  },

  /**
   * QC results were written: `added` are new check ids, `changedItems` the old and new items of the results
   * that already existed (edited or moved). Every item involved is locked at once, before either part.
   */
  async qcWritten(db: Db, added: string[], changedItems: string[]): Promise<void> {
    const items = added.length
      ? (await db.query<{ item_id: string }>("select distinct item_id from qc_checks where check_id = any($1)", [added])).rows
      : [];
    await lockItems(db, [...items.map((r) => r.item_id), ...changedItems]);
    await this.qcAdded(db, added);
    if (changedItems.length) await this.qcChanged(db, changedItems);
  },

  /** New QC results were inserted. */
  async qcAdded(db: Db, checkIds: string[]): Promise<void> {
    if (!checkIds.length) return;
    const items = await db.query<{ item_id: string }>("select distinct item_id from qc_checks where check_id = any($1)", [checkIds]);
    await lockItems(db, items.rows.map((r) => r.item_id));
    await boardAdded(db, { qcIds: checkIds });
  },

  /** QC results of these items were edited or deleted. */
  async qcChanged(db: Db, itemIds: string[]): Promise<void> {
    await lockItems(db, itemIds);
    await recomputeBoard(db, itemIds);
  },
};

export interface SummariesStatus {
  ready: boolean;
  builtAt: string;
  rebuilding: { startedAt: string; done: number; total: number } | null;
  lastError: string;
}

// One rebuild at a time across server processes; its own key, so other rebuilds run alongside (rebuild-locks.ts).
const LOCK_KEY = REBUILD_LOCKS.itemSummaries;
// Items per rebuild piece: adjusted so a piece takes about a second (items differ a lot in how many events
// they have), which keeps saves on those items from waiting long.
const FIRST_CHUNK = 25;
const MAX_CHUNK = 400;
const PIECE_MS = 1000;

/** Whether the summaries are usable, and rebuilding them. */
export class ItemSummaries {
  private rebuildRun: Promise<void> | null = null;
  private progress: SummariesStatus["rebuilding"] = null;
  private lastError = "";
  private skipIfReady = true;
  /** Tests only: awaited after each rebuild piece (so a test can see the rebuilds overlap). */
  afterPiece: ((done: number, total: number) => Promise<void>) | null = null;

  constructor(private pool: Pool) {}

  async ready(): Promise<boolean> {
    const res = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from item_summary_state where id = 1");
    return res.rows[0]?.ok === true;
  }

  /** Called before each read: when not ready, a rebuild starts in the background and false is returned. */
  async usable(): Promise<boolean> {
    let ok = false;
    try {
      ok = await this.ready();
    } catch (err) {
      // e.g. the tables are not there yet (schema not applied): read the events directly.
      this.lastError = String(err instanceof Error ? err.message : err);
      return false;
    }
    if (!ok) void this.rebuild().catch(() => undefined);
    return ok;
  }

  async status(): Promise<SummariesStatus> {
    let ready = false;
    let builtAt = "";
    try {
      const res = await this.pool.query<{ ok: boolean; built_at: string }>(
        "select gen = built_gen as ok, built_at from item_summary_state where id = 1",
      );
      ready = res.rows[0]?.ok === true;
      builtAt = res.rows[0]?.built_at ?? "";
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
    }
    return { ready, builtAt, rebuilding: this.progress, lastError: this.lastError };
  }

  /** The summaries no longer match (events or QC results were written without updating them). */
  static async markStale(db: Db): Promise<void> {
    await db.query(
      `insert into item_summary_state (id, gen, built_gen) values (1, 2, 0)
       on conflict (id) do update set gen = item_summary_state.gen + 1`,
    );
  }

  /** Rebuild every summary from the events, a few items at a time. One at a time per process. */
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

  private async rebuildNow(): Promise<void> {
    const lock = await this.pool.connect();
    try {
      await lock.query("select pg_advisory_lock($1)", [LOCK_KEY]);
      try {
        const st = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from item_summary_state where id = 1");
        if (st.rows[0]?.ok && this.skipIfReady) return;
        await this.pool.query("insert into item_summary_state (id, gen, built_gen) values (1, 1, 0) on conflict (id) do nothing");
        const gen = Number((await this.pool.query<{ gen: number }>("select gen from item_summary_state where id = 1")).rows[0].gen);
        // Every item with events (one index probe per item, not a scan of the events) and every listed item.
        const res = await this.pool.query<{ id: string }>(
          `with recursive t as (
             select min(item_id) as id from events
             union all
             select (select min(item_id) from events where item_id > t.id) from t where t.id is not null)
           select id from t where id is not null
           union select item_id from items
           union select item_id from qc_checks
           order by 1`,
        );
        const ids = res.rows.map((r) => r.id);
        const started = Date.now();
        this.progress = { startedAt: new Date().toISOString(), done: 0, total: ids.length };
        console.log(`[item summaries] rebuilding ${ids.length} items`);
        let chunk = FIRST_CHUNK;
        for (let i = 0; i < ids.length; ) {
          const piece = ids.slice(i, i + chunk);
          const t = Date.now();
          await this.rebuildPiece(lock, piece);
          i += piece.length;
          this.progress.done = i;
          if (this.afterPiece) await this.afterPiece(i, ids.length);
          const ms = Date.now() - t;
          if (ms > PIECE_MS * 2) chunk = Math.max(1, Math.floor(chunk / 2));
          else if (ms < PIECE_MS / 2) chunk = Math.min(MAX_CHUNK, chunk * 2);
        }
        const done = await this.pool.query(
          "update item_summary_state set built_gen = $1, built_at = $2 where id = 1 and gen = $1",
          [gen, new Date().toISOString()],
        );
        this.lastError = done.rowCount ? "" : "Events were changed outside the app during the rebuild; it will run again.";
        console.log(`[item summaries] rebuilt in ${Math.round((Date.now() - started) / 1000)} s${done.rowCount ? "" : " (stale again)"}`);
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
      }
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      console.error("[item summaries] rebuild failed:", err);
      throw err;
    } finally {
      lock.release();
      this.skipIfReady = true;
    }
  }

  /** Recount some items' summaries, under their per-item locks (saves on other items carry on). */
  private async rebuildPiece(client: PoolClient, itemIds: string[]): Promise<void> {
    // On the connection holding the rebuild lock (rebuild-locks.ts): a rebuild uses one pool connection.
    try {
      await client.query("begin");
      // Big items' histories are sorted in memory rather than on disk.
      await client.query("set local work_mem = '64MB'");
      await summaries.itemsChanged(client, itemIds);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    }
  }
}
