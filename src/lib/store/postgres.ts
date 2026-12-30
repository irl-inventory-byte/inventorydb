import { returnChecks } from "../qc-return";
import { Pool, type PoolClient } from "pg";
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
import { LEGACY_ATTACHMENT_URL } from "./backend";
import { RECEIPT_GROUP_COLS, isEmptyQuery } from "./event-query";
import { DAY_TABLES, EventTotals, TOTAL_TABLES, applyTotalsChange, hourStart, itemTypeOf, totalsOf, typeSql, wholeHours, type TotalCol } from "./event-totals";
import { spanPlan } from "./fo-spans";
import { FoCheckouts, LIVE, NEXT, eventFoCols, foChanges, foDeleteItem, foTypesSync, lockEvents, lockItems, nextCovers, refreshFo, type FoChange } from "./fo-checkouts";

import { ItemSummaries, eventKeys, lockChecks, summaries, summaryFor, type LatestKind } from "./item-summaries";
import { readBoard } from "./rig-board";

import { ReceiptHeads, batchesOf, refreshBatches, typeMask } from "./receipt-heads";

/**
 * Replit's own PostgreSQL database (DATABASE_URL): the same tables and columns as Supabase (db/schema.sql).
 *
 * Every table has a hidden `_seq` column that numbers rows in the order they were added; reads are sorted by
 * it, so "oldest first" works exactly like before. Rows copied from Supabase keep Supabase's _seq.
 *
 * The database sits next to the app, so every read goes straight to it; nothing is kept between reads. The
 * events table (5 lakh rows a day expected) is never read whole: pages count in SQL (countEvents), look up
 * each item's newest event (latestPerItem) or read just the rows they show (queryEvents). Running totals
 * (event-totals.ts) and per-item summaries (item-summaries.ts) are kept in step in the same transactions.
 */
const CHUNK = 500; // rows per insert statement (well under Postgres's 65,535 parameter limit)
const SEARCH_LOOKUP_MAX = 20_000; // Receipts search: up to this many matching batches are looked up by id

/**
 * The event columns the event totals (their hour, item type and every TotalCol) and the FO check-outs (which
 * events are check-outs, their next movement, FO and hubs) are worked out from. An edit that changes none of
 * them (a receipt note, recorded_at) leaves both as they are.
 */
const MOVE_COLS = [
  "item_id", "occurred_at", "action", "status_after", "hub", "from_hub",
  "from_id", "from_person", "to_id", "to_person", "recorded_by",
] as const;
const tabs = Object.keys(TABS) as TabName[];
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const EVENT_COLS = TABS.events.map((c) => `e.${ident(c)}`).join(", ");

/** Every timestamp is stored as YYYY-MM-DDTHH:MM:SS+05:30, so the IST day and hour are plain slices. */
const DIM_SQL: Record<CountDim, string> = {
  day: "substr(e.occurred_at, 1, 10)",
  hour: "(substr(e.occurred_at, 12, 2)::int)::text",
  action: "e.action",
  status_after: "e.status_after",
  from_id: "e.from_id",
  to_id: "e.to_id",
  from_person: "e.from_person",
  to_person: "e.to_person",
  hub: "e.hub",
  from_hub: "e.from_hub",
  item_id: "e.item_id",
  item_type: `(case when i.item_id is null then '' else ${typeSql("i")} end)`,
};

/** The same dimensions read from a totals table aliased `e` (see event-totals.ts). */
const TOTAL_DIM_SQL: Record<Exclude<CountDim, "item_id">, string> = {
  day: "substr(e.hour, 1, 10)",
  hour: "(substr(e.hour, 12, 2)::int)::text",
  action: "e.action",
  status_after: "e.status_after",
  from_id: "e.from_id",
  to_id: "e.to_id",
  from_person: "e.from_person",
  to_person: "e.to_person",
  hub: "e.hub",
  from_hub: "e.from_hub",
  item_type: "e.item_type",
};

/** The totals columns each filter field needs; a field missing here (item ids, batches…) needs the events. */
const FILTER_COLS: Partial<Record<keyof EventFilter, TotalCol[]>> = {
  actions: ["action"],
  notActions: ["action"],
  statuses: ["status_after"],
  people: ["from_id", "to_id"],
  alsoPeople: ["from_id", "to_id"],
  fromIds: ["from_id"],
  toIds: ["to_id"],
  hubs: ["hub"],
  anyHubs: ["hub", "from_hub"],
  itemTypes: ["item_type"],
  // lower(lower(x)) = lower(x), so eventWhere's condition works on the totals' lower-case column too
  recordedBy: ["recorded_by"],
  since: [],
  until: [],
};

/** Filter fields the fo_checkouts table can answer (it has these columns; item types go through items). */
const FO_FILTER_KEYS = new Set<keyof EventFilter>(["itemIds", "toIds", "hubs", "anyHubs", "since", "until", "itemTypes"]);

/** The filter without actions / statuses, when everything else in it can be read from fo_checkouts. */
function foFilter(f: EventFilter): EventFilter | null {
  const { actions: _a, statuses: _s, ...rest } = f;
  for (const [k, v] of Object.entries(rest) as [keyof EventFilter, unknown][]) {
    if (v !== undefined && !FO_FILTER_KEYS.has(k)) return null;
  }
  return rest;
}

/** since / until as IST days (YYYY-MM-DD), when both are midnight IST or unset; null otherwise. */
function wholeDays(f: EventFilter): { from?: string; to?: string } | null {
  const day = (t: string | undefined) => {
    if (t === undefined) return undefined;
    const m = /^(\d{4}-\d{2}-\d{2})T00:00:00\+05:30$/.exec(t);
    return m ? m[1] : null;
  };
  const from = day(f.since);
  const to = day(f.until);
  if (from === null || to === null) return null;
  return { from, to };
}

/** Exactly the FO check-outs: action check_out and status_after with_fo. */
const isFoCheckout = (f: EventFilter) =>
  f.actions !== undefined &&
  f.statuses !== undefined &&
  new Set(f.actions).size === 1 &&
  f.actions[0] === "check_out" &&
  new Set(f.statuses).size === 1 &&
  f.statuses[0] === "with_fo";

const whereSql = (where: string[]) => (where.length ? ` where ${where.join(" and ")}` : "");

/** SQL conditions (and their parameters) for an EventFilter, on the events table aliased `a`. */
function eventWhere(f: EventFilter, params: unknown[], a: string): string[] {
  const where: string[] = [];
  const add = (sql: (p: string) => string, value: unknown) => {
    params.push(value);
    where.push(sql(`$${params.length}`));
  };
  const list = (l: string[]) => [...new Set(l)];
  // `x = any($1)` with one value is planned as if it matched many rows, which can turn a 50-row page of one
  // person's events into a scan of millions (the newest-first index on that person is not used); one value
  // is compared with `=` instead.
  const one = (sql: string, l: string[]) => {
    const vals = list(l);
    if (vals.length === 1) add((p) => `${sql} = ${p}`, vals[0]);
    else add((p) => `${sql} = any(${p})`, vals);
  };
  if (f.itemIds) add((p) => `${a}.item_id = any(${p})`, list(f.itemIds));
  if (f.batchIds) add((p) => `${a}.batch_id = any(${p})`, list(f.batchIds));
  if (f.eventIds) add((p) => `${a}.event_id = any(${p})`, list(f.eventIds));
  if (f.actions) add((p) => `${a}.action = any(${p})`, list(f.actions));
  if (f.notActions?.length) add((p) => `not (${a}.action = any(${p}))`, list(f.notActions));
  if (f.statuses) one(`${a}.status_after`, f.statuses);
  if (f.people) add((p) => `(${a}.from_id = any(${p}) or ${a}.to_id = any(${p}))`, list(f.people));
  if (f.alsoPeople) add((p) => `(${a}.from_id = any(${p}) or ${a}.to_id = any(${p}))`, list(f.alsoPeople));
  if (f.fromIds) add((p) => `${a}.from_id = any(${p})`, list(f.fromIds));
  if (f.toIds) add((p) => `${a}.to_id = any(${p})`, list(f.toIds));
  if (f.hubs) add((p) => `${a}.hub = any(${p})`, list(f.hubs));
  if (f.anyHubs) {
    const hubs = list(f.anyHubs);
    if (hubs.length === 1) add((p) => `(${a}.hub = ${p} or ${a}.from_hub = ${p})`, hubs[0]);
    else add((p) => `(${a}.hub = any(${p}) or ${a}.from_hub = any(${p}))`, hubs);
  }
  if (f.recordedBy) one(`lower(${a}.recorded_by)`, f.recordedBy);
  if (f.since !== undefined) add((p) => `${a}.occurred_at >= ${p}`, f.since);
  if (f.until !== undefined) add((p) => `${a}.occurred_at < ${p}`, f.until);
  if (f.itemTypes) add((p) => `${a}.item_id in (select t.item_id from items t where ${typeSql("t")} = any(${p}))`, list(f.itemTypes));
  return where;
}

export function createPool(connectionString: string): Pool {
  // Opening a connection to the database takes ~1 s (TLS), and with a 30 s idle timeout every connection was
  // closed between the once-a-minute refreshes, so the first queries after any quiet half minute (a person's
  // next click included) waited for new connections. Keep 2 open always and the rest for 5 minutes.
  const pool = new Pool({ connectionString, max: 8, min: 2, idleTimeoutMillis: 5 * 60_000 });
  // A connection dropped by the server (restart, failover, idle-in-transaction timeout, pg_terminate_backend)
  // must not crash the process. node-postgres emits 'error' on the client itself, and pg-pool only listens
  // for it while the client is idle in the pool: a checked-out client (a rebuild, fill, repair or long read
  // sitting between statements in a transaction) with no listener of its own throws it as an uncaught
  // exception. So every client gets a listener for its whole life, attached when it is created. The job using
  // it then fails normally (its next query rejects), and pg-pool discards the client on release because it is
  // no longer queryable.
  pool.on("connect", (client) => {
    client.on("error", (err) => console.error("[postgres] connection error:", err.message));
  });
  // While idle, the pool's own listener also fires and removes the client; the client listener above logs it.
  pool.on("error", () => undefined);
  // Queries over a second are logged (the events table is large; this shows which read needs an index).
  const query = pool.query.bind(pool) as (text: string, values?: unknown[]) => Promise<unknown>;
  pool.query = (async (text: string, values?: unknown[]) => {
    const started = performance.now();
    try {
      return await query(text, values);
    } finally {
      const ms = Math.round(performance.now() - started);
      if (ms > 1000) {
        // The start and the end (where / order / limit), so the log shows which read it was.
        const q = String(text).replace(/\s+/g, " ").trim();
        console.warn(`[postgres] slow query ${ms} ms: ${q.length > 520 ? `${q.slice(0, 120)} … ${q.slice(-400)}` : q}`);
      }
    }
  }) as typeof pool.query;
  return pool;
}

/**
 * Thrown inside a save's transaction when another save changed what it read in a way its locks could not
 * prevent; the transaction is rolled back and run again (see tx).
 */
class SaveRaced extends Error {
  constructor() {
    super("another save stored the same event meanwhile");
  }
}

/**
 * An append of an event whose id is already stored with different values: a different event, not the same
 * save run twice. The whole save is rolled back; nothing of it is stored.
 */
export class EventIdTaken extends Error {
  constructor(readonly eventIds: string[]) {
    super(
      `Event id ${eventIds.slice(0, 3).join(", ")}${eventIds.length > 3 ? ` and ${eventIds.length - 3} more` : ""} ` +
        "is already used by a different event. Nothing was saved; please try again.",
    );
  }
}

export class PostgresBackend implements TableBackend {
  /** Running totals of events, for fast counts (see event-totals.ts). */
  readonly totals: EventTotals;
  /** FO check-outs and how long each lasted, for field usage (see fo-checkouts.ts). */
  readonly fo: FoCheckouts;
  /** One row per receipt, for the Receipts page (see receipt-heads.ts). */
  readonly receiptHeads: ReceiptHeads;
  /** Each item's newest events and the rig leaderboard, kept per item (see item-summaries.ts). */
  readonly summaries: ItemSummaries;
  /** Saves run again after a deadlock since this process started (see tx). */
  deadlockRetries = 0;
  /** Saves run again because another save stored one of their new events meanwhile (SaveRaced, see write). */
  raceRetries = 0;

  constructor(private pool: Pool) {
    this.totals = new EventTotals(pool);
    this.fo = new FoCheckouts(pool);
    this.summaries = new ItemSummaries(pool);
    this.receiptHeads = new ReceiptHeads(pool);
  }

  /**
   * Run `fn` in one transaction that writes events or items (and so event totals). Both tables are locked
   * first, in the same order as a totals rebuild (EventTotals.rebuildPiece), so a save waits for a rebuild
   * piece instead of deadlocking with it. ROW EXCLUSIVE does not block other saves or any read.
   *
   * Two saves can still deadlock on the totals rows (an edit takes away its old counts and then adds the new
   * ones, so two edits of nearby events may update the same per-day or all-time rows in opposite orders).
   * Postgres then rolls one of them back whole, so it is simply run again. A save that finds another save got
   * in between in a way its locks don't prevent (SaveRaced) is run again the same way.
   */
  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.txOnce(fn);
      } catch (err) {
        const deadlock = (err as { code?: string } | null)?.code === "40P01";
        if ((!deadlock && !(err instanceof SaveRaced)) || attempt >= 5) throw err;
        if (deadlock) this.deadlockRetries++;
        else this.raceRetries++;
        await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 50));
      }
    }
  }

  private async txOnce<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("lock table events, items in row exclusive mode");
      const out = await fn(client);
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
   * A write to items that may change items' types: event totals are split by item type, so the events of an
   * item whose type changes (or that is added after its events, or removed) move to the new type's totals.
   */
  private async itemWrite(client: PoolClient, itemIds: string[], newType: (id: string) => string, write: () => Promise<void>) {
    const ids = [...new Set(itemIds.map((id) => id.trim()).filter(Boolean))];
    // The items' locks first (the per-item locks event saves take before counting their events), so no save of
    // these items' events runs between reading the old types and the commit. Without them, an event added by
    // another save meanwhile was missed by the take-away below but seen by the add-back (or counted by that save
    // under the old type after the change): counted twice, or in the wrong type's group (caught by
    // test-rebuild-saves under constant saving). An item not stored yet is locked the same way (an advisory key).
    await lockItems(client, ids);
    const res = await client.query<{ item_id: string; t: string }>(
      `select item_id, ${typeSql("i")} as t from items i where i.item_id = any($1)`,
      [ids],
    );
    const old = new Map(res.rows.map((r) => [r.item_id, r.t]));
    const changed = ids.filter((id) => (old.get(id) ?? "") !== newType(id));
    const totalsBefore = changed.length ? await totalsOf(client, "e.item_id = any($1)", [changed]) : [];
    await write();
    // Field usage keeps each item's type on its day rows: checked for every written item, under its lock (after
    // the totals and before the item summaries, the same lock order as event saves).
    await foTypesSync(client, ids);
    if (changed.length) {
      // The rig leaderboard only counts rigs.
      await summaries.typesChanged(client, changed);
      // Receipts are split by item type too: the batches these items are in are worked out again.
      await refreshBatches(client, await batchesOf(client, "e.item_id = any($1)", [changed]));
      // The totals last, like every event save (see write).
      await applyTotalsChange(client, totalsBefore, "e.item_id = any($1)", [changed]);
    }
  }

  /** The item and time of these events, as stored now. */
  private async eventPlaces(client: PoolClient, eventIds: string[]): Promise<FoChange[]> {
    const res = await client.query<FoChange>("select item_id, occurred_at from events where event_id = any($1)", [eventIds]);
    return res.rows;
  }

  /**
   * The ids of `rows` (events about to be upserted) that are new or change a column the event totals or the
   * FO check-outs depend on, and which of the ids are already stored. Call after lockEvents, so the stored
   * values cannot change before the write.
   */
  private async movedEvents(client: PoolClient, tab: TabName, rows: Row[]): Promise<{ moved: string[]; stored: Set<string> }> {
    // The stored row after the upsert: the last row given for each id (see insert), as text.
    const want = new Map<string, string[]>();
    const columns = TABS[tab];
    const at = MOVE_COLS.map((c) => (columns as readonly string[]).indexOf(c));
    for (const r of this.clean(tab, rows)) {
      want.delete(r[0]);
      want.set(r[0], at.map((i) => r[i]));
    }
    const res = await client.query<Record<string, string | null>>(
      `select event_id, ${MOVE_COLS.map(ident).join(", ")} from events where event_id = any($1)`,
      [[...want.keys()]],
    );
    const stored = new Map(res.rows.map((r) => [String(r.event_id), MOVE_COLS.map((c) => String(r[c] ?? ""))]));
    const moved = [...want].filter(([id, v]) => {
      const s = stored.get(id);
      return !s || v.some((x, i) => x !== s[i]);
    }).map(([id]) => id);
    return { moved, stored: new Set(stored.keys()) };
  }

  /** Insert or update rows of `tab`, keeping event totals, FO check-outs and item summaries in step. */
  async commitQcIssue(events: Row[], items: Row[], issue: Row) {
    await this.write("events", events, "error", { items, issue });
  }

  private async write(tab: TabName, rows: Row[], onConflict: "error" | "update", qc?: { items: Row[]; issue: Row }) {
    if (tab === "events") {
      const ids = [...new Set(rows.map((r) => String(r.event_id ?? "")))];
      const checks: Row[] = qc?.issue.labels ? JSON.parse(qc.issue.checks) : qc?.issue.returnBatch ? returnChecks(rows) : [];
      const checkIds = checks.map(c => c.check_id);
      await this.tx(async (client) => {
        // Match the QC writer's check-before-item lock order. The movement,
        // inspection reset and ticket reopening must commit or roll back together.
        if (checks.length) {
          await lockChecks(client, checkIds);
          await this.insert(client, "qc_checks", checks, "error");
        }
        // An updated event's old values, read once no other save of the same event is in progress: its old
        // item and time (its FO check-out rows may change too), its summary keys, and what it adds to the totals.
        if (onConflict === "update") await lockEvents(client, ids);
        // Only events that are new or whose counted columns change touch the totals and field usage. An edit
        // of just the note (or recorded_at) of a big past handover would otherwise take its counts away and
        // add them back on the shared totals rows and recompute field usage of all its items from then on
        // (seconds at 5 lakh events a day), while other saves wait for those rows and item locks.
        const { moved, stored } =
          onConflict === "update" ? await this.movedEvents(client, tab, rows) : { moved: [] as string[], stored: new Set<string>() };
        // Stored events whose counted columns change: their old values are taken away from the totals.
        const edited = moved.filter((id) => stored.has(id));
        const old = edited.length ? await eventFoCols(client, edited) : [];
        // Everything read about the events as stored before the write (the new rows are inserted below, and must
        // not show up here as an old value): their summary keys, and the batches they were in (receipts; an
        // edit could move one) as well as those they are in now.
        const before = onConflict === "update" ? await eventKeys(client, ids) : [];
        let batches = rows.map((r) => String(r.batch_id ?? ""));
        if (onConflict === "update") batches.push(...(await batchesOf(client, "e.event_id = any($1)", [ids])));
        // The items of the counted events, old and new, are locked (in one sorted call, before any totals row) before
        // the events are counted: a change of an item's type (itemWrite) moves all of the item's events between the
        // totals' item-type groups, and must not run between this save's counting and its commit (see itemWrite).
        // New events are first counted by applyTotalsChange at the end and nothing reads them before, so they are
        // inserted before the lock: the insert of a big handover (seconds, cold, at 5 lakh events a day) then runs
        // without item locks, and saves of the same items don't wait for it (measured in scripts/LOAD-TEST.md).
        // An edit counts its events' old values (totalsBefore) under the lock, before its rows are updated. So an
        // upsert that both adds and edits events (e.g. a receipt edit that adds rows to a big handover) runs in
        // three steps: insert the new rows, lock every item (stored and new, one call: two calls would take item
        // locks out of the one sorted order every save keeps, and two such saves could deadlock), then count and
        // update the stored rows (only rows already there, so quick). The new rows are not committed until the
        // end, so no other save sees them half-counted; the totals are only touched last, as always.
        const fresh = rows.filter((r) => !stored.has(String(r.event_id ?? "")));
        const kept = rows.filter((r) => stored.has(String(r.event_id ?? "")));
        if (onConflict === "error") {
          // An append stores only events not stored yet (moved is filled here: the events it stored). The same
          // handover saved twice at the same moment (or a save run again after a first try that did commit)
          // carries the same event ids and values: the second one waits for the first's rows, then finds them
          // stored and adds nothing, so every count stays once. A stored event with other values under the same
          // id is a different event: refused (EventIdTaken), and the whole save rolled back.
          const added = new Set(await this.insert(client, tab, rows, "skip"));
          if (ids.some((id) => !added.has(id))) {
            await this.sameAsStored(client, tab, rows.filter((r) => !added.has(String(r.event_id ?? ""))));
          }
          if (qc && added.size !== ids.length) throw new Error("QC checkout events already exist.");
          if (!added.size) return;
          moved.push(...ids.filter((id) => added.has(id)));
          batches = rows.filter((r) => added.has(String(r.event_id ?? ""))).map((r) => String(r.batch_id ?? ""));
        } else {
          const replaced = fresh.length ? await this.insert(client, tab, fresh, onConflict) : [];
          // Another save stored one of the "new" events after it was read above (its insert committed meanwhile,
          // or this insert waited for it): this replaced a row whose old values were never taken away from the
          // totals. Run it again, now as an edit. (With item locks taken before the insert, this case used to end
          // in a deadlock with that save, and was run again the same way.)
          if (replaced.length) throw new SaveRaced();
        }
        if (moved.length) {
          const movedSet = new Set(moved);
          await lockItems(client, [
            ...old.map((o) => String(o.item_id ?? "")),
            ...rows.filter((r) => movedSet.has(String(r.event_id ?? ""))).map((r) => String(r.item_id ?? "").trim()),
          ]);
        }
        if (qc?.issue.returnBatch) {
          await returnToQc(client, qc.items, qc.issue);
        } else if (qc) {
          // Existing items only, under the event save's item locks. Never overwrite
          // item types or metadata: changing those needs itemWrite's recount.
          if (qc.issue.labels) {
            // Check the exact custody version under the same locks as the movement.
            const held = await client.query(`select i.item_id from items i join jsonb_to_recordset($1)
              x(item_id text, last_event_id text, status text, current_holder text, current_hub text)
              on i.item_id=x.item_id and i.status=x.status and i.current_holder=x.current_holder
              and i.current_hub=x.current_hub and i.last_event_id=x.last_event_id where i.item_type='rig' for update of i`, [qc.issue.expected]);
            if (held.rowCount !== qc.items.length) throw Error('Stale label handoff');
            await client.query(`insert into qc_handoff_labels(id,ic,cycle,name,city,remark,at_ms,copies,recipient)
              select id,ic,cycle,name,city,remark,at,copies,recipient from jsonb_to_recordset($1)
              x(id text,ic text,cycle text,name text,city text,remark text,at bigint,copies int,recipient text)`, [qc.issue.labels]);
          }
          const custody = await client.query(`update items i set status=x.status, current_holder=x.current_holder,
            current_hub=x.current_hub, sub_team=x.sub_team, last_event_id=x.last_event_id, updated_at=x.updated_at
            from jsonb_to_recordset($1) x(item_id text,status text,current_holder text,current_hub text,
              sub_team text,last_event_id text,updated_at text) where i.item_id=x.item_id`, [JSON.stringify(qc.items)]);
          if (custody.rowCount !== qc.items.length) throw new Error("QC checkout item missing.");
          const t = qc.issue;
          if (t.labels) { /* no FO booking to update */ } else if (t.swapBatch) {
            const updated = await client.query(`update qc_tracker set rig_ids=$2, release_log=$3,
              issued_at=$4, issued_by=$5, issue_batch=$6, updated_at=$4, confirmed_at='', confirmed_by='',
              handover_owner='', handover_name=''
              where booking_id=$1 and issue_batch=$7 and rig_ids=$8 and release_log=$9 and fo_id=$10
                and handover_owner=$11 and cancel_at='' and leave_at='' and exit_at=''`,
              [t.booking_id,t.rig_ids,t.release_log,t.issued_at,t.issued_by,t.issue_batch,
                t.swapBatch,t.swapRigs,t.swapLog,t.fo_id,t.swapOwner]);
            if (updated.rowCount !== 1) throw new Error("Replacement reservation changed.");
          } else {
          // Compare against the original assignment, then correct it in the same custody transaction.
          const ticket = await client.query(`update qc_tracker set handover_owner='', handover_name='',
            fo_id=coalesce($11,fo_id), fo_name=coalesce($12,fo_name), fo_phone=coalesce($13,fo_phone),
            edit_reason=coalesce($14,edit_reason), edit_count=coalesce($15,edit_count), edit_at=coalesce($16,edit_at),
            reported_at=case when reported_at='' then $9 else reported_at end,
            reported_by=case when reported_at='' then $10 else reported_by end,
            hand_at=$19, hand_by=$20, issued_at=$2, issued_by=$3, issue_batch=$4, updated_at=$2
            where booking_id=$1 and issued_at='' and issue_batch='' and cancel_at='' and leave_at='' and exit_at=''
              and fo_id=$5 and rig_ids=$6 and ready_at=$7 and report_at=$8
              and ($17::text is null or (handover_owner=$17 and updated_at=$18))`,
            [t.booking_id, t.issued_at, t.issued_by, t.issue_batch, t.previousFoId ?? t.fo_id, t.rig_ids, t.ready_at, t.report_at,
              t.reported_at, t.reported_by || "",
              ...(t.previousFoId !== undefined ? [t.fo_id,t.fo_name,t.fo_phone,t.edit_reason,t.edit_count,t.edit_at,t.previousOwner,t.previousUpdate]
                : [null,null,null,null,null,null,null,null]), t.hand_at || t.issued_at, t.hand_by || t.issued_by]);
          if (ticket.rowCount !== 1) throw new Error("QC ticket changed. Reopen it before sending.");
          }
        }
        const totalsBefore = edited.length ? await totalsOf(client, "e.event_id = any($1)", [edited]) : [];
        if (kept.length) await this.insert(client, tab, kept, onConflict);
        // Field usage only for events that are new or changed in a column it uses.
        if (moved.length) await refreshFo(client, foChanges(old, await eventFoCols(client, moved)));
        // Item summaries after the FO check-outs: their per-item locks are always taken in that order.
        if (onConflict === "update") await summaries.eventsWritten(client, ids, before);
        else await summaries.eventsAdded(client, moved);
        if (checks.length) await summaries.qcWritten(client, checkIds, []);
        await refreshBatches(client, batches);
        // The totals last (only what changed): their shared all-time / per-day rows are what every other save
        // of the same hour updates too, so they are held for the shortest time.
        if (moved.length) await applyTotalsChange(client, totalsBefore, "e.event_id = any($1)", [moved]);
      });
      return;
    }
    if (tab === "qc_checks") {
      // QC results feed the rig leaderboard.
      const ids = [...new Set(rows.map((r) => String(r.check_id ?? "")))];
      await this.tx(async (client) => {
        // No other save of these results runs between reading their current items and updating the summaries.
        await lockChecks(client, ids);
        const res = await client.query<{ check_id: string; item_id: string }>(
          "select check_id, item_id from qc_checks where check_id = any($1)",
          [ids],
        );
        await this.insert(client, tab, rows, onConflict);
        const existed = new Set(res.rows.map((r) => r.check_id));
        const changed = rows.filter((r) => existed.has(String(r.check_id ?? ""))).map((r) => String(r.item_id ?? ""));
        await summaries.qcWritten(
          client,
          ids.filter((id) => !existed.has(id)),
          existed.size ? [...res.rows.map((r) => r.item_id), ...changed] : [],
        );
      });
      return;
    }
    if (tab === "items") {
      const type = new Map<string, string>();
      for (const r of rows) type.set(String(r.item_id ?? "").trim(), itemTypeOf(String(r.item_type ?? "")));
      await this.tx((client) =>
        this.itemWrite(client, [...type.keys()], (id) => type.get(id)!, async () => void (await this.insert(client, tab, rows, onConflict))),
      );
      return;
    }
    await this.insert(this.pool, tab, rows, onConflict);
  }

  /** Every column of the tab as text, nothing else; a missing value is blank (same as the Supabase backend). */
  private clean(tab: TabName, rows: Row[]): string[][] {
    const columns = TABS[tab];
    return rows.map((r) => columns.map((c) => (r[c] === undefined || r[c] === null ? "" : String(r[c]))));
  }

  private toRow(tab: TabName, r: Record<string, unknown>): Row {
    const row: Row = {};
    for (const c of TABS[tab]) row[c] = r[c] === null || r[c] === undefined ? "" : String(r[c]);
    return row;
  }

  /** The tables are created with db/schema.sql. This only checks they are there. */
  async ensureTabs() {
    const res = await this.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1)",
      [tabs],
    );
    const have = new Set(res.rows.map((r) => r.table_name));
    const missing = tabs.filter((t) => !have.has(t));
    if (missing.length) throw new Error(`The database is missing these tables: ${missing.join(", ")}. Run db/schema.sql.`);
  }

  private async count(tab: TabName): Promise<number> {
    const res = await this.pool.query<{ n: string }>(`select count(*)::text as n from ${ident(tab)}`);
    return Number(res.rows[0].n);
  }

  /** All rows (or those added after `afterSeq`), oldest first. */
  private async select(tab: TabName, afterSeq = 0): Promise<{ rows: Row[]; maxSeq: number }> {
    const cols = TABS[tab].map(ident).join(", ");
    const res = await this.pool.query(`select ${cols}, _seq from ${ident(tab)} where _seq > $1 order by _seq`, [afterSeq]);
    let maxSeq = afterSeq;
    const rows = res.rows.map((r: Record<string, unknown>) => {
      const seq = Number(r._seq);
      if (seq > maxSeq) maxSeq = seq;
      return this.toRow(tab, r);
    });
    return { rows, maxSeq };
  }

  /**
   * Postgres's own running insert/update/delete counts per table (pg_stat_user_tables): one tiny query for
   * every table, so the kept copies are only downloaded again when their table really changed. The counts
   * reach this view within a few seconds of a commit and start again from zero after a database restart
   * (a changed number either way, so the copy is just read again).
   */
  async changeMarks(): Promise<Map<string, string>> {
    const res = await this.pool.query<{ t: string; m: string }>(
      "select relname as t, (n_tup_ins + n_tup_upd + n_tup_del)::text as m from pg_stat_user_tables where schemaname = 'public' and relname = any($1)",
      [tabs],
    );
    return new Map(res.rows.map((r) => [r.t, r.m]));
  }

  async hasAcknowledgment(batchId: string): Promise<boolean> {
    const result = await this.pool.query("select 1 from acknowledgments where batch_id = $1 limit 1", [batchId]);
    return result.rows.length > 0;
  }

  async readAll(tab: TabName): Promise<Row[]> {
    // The events table is far too big to read whole (5 lakh rows a day). Use queryEvents / countEvents /
    // latestPerItem instead; reading it all is a bug, so it fails loudly.
    if (tab === "events") throw new Error("Reading the whole events table is not allowed: use a targeted event query.");
    return (await this.select(tab)).rows;
  }

  /**
   * Throws EventIdTaken unless each of `rows` (not inserted by an append because its id is stored) equals the
   * stored row in every column: the same event saved again, not another event with the same id.
   */
  private async sameAsStored(client: PoolClient, tab: TabName, rows: Row[]) {
    const columns = TABS[tab];
    const res = await client.query<Record<string, unknown>>(
      `select ${columns.map(ident).join(", ")} from ${ident(tab)} where ${ident(columns[0])} = any($1)`,
      [rows.map((r) => String(r[columns[0]] ?? ""))],
    );
    const stored = new Map(this.clean(tab, res.rows.map((r) => this.toRow(tab, r))).map((r) => [r[0], r.join("\u0000")]));
    const taken = this.clean(tab, rows).filter((r) => stored.get(r[0]) !== r.join("\u0000")).map((r) => r[0]);
    if (taken.length) throw new EventIdTaken([...new Set(taken)]);
  }

  /**
   * With onConflict "update", returns the keys of the rows that replaced a stored row; with "skip" (a row whose
   * key is stored is left out, also one stored by another save meanwhile), the keys of the rows inserted;
   * with "error", nothing.
   */
  private async insert(client: Pool | PoolClient, tab: TabName, rows: Row[], onConflict: "error" | "update" | "skip"): Promise<string[]> {
    const columns = TABS[tab];
    const key = columns[0];
    let list = this.clean(tab, rows);
    if (onConflict === "update") {
      // The same key twice in one statement is refused by Postgres, so the last one wins.
      const byKey = new Map<string, string[]>();
      for (const r of list) {
        byKey.delete(r[0]);
        byKey.set(r[0], r);
      }
      list = [...byKey.values()];
    }
    const cols = columns.map(ident).join(", ");
    const update = columns
      .slice(1)
      .map((c) => `${ident(c)} = excluded.${ident(c)}`)
      .join(", ");
    const replaced: string[] = [];
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      const params: string[] = [];
      const values = part
        .map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(", ")})`)
        .join(", ");
      // A row that replaced a stored one has its xmax set (to this transaction) by the update; a new row's is 0.
      const tail =
        onConflict === "update"
          ? ` on conflict (${ident(key)}) do ${update ? `update set ${update}` : "nothing"} returning ${ident(key)}::text as k, xmax::text <> '0' as replaced`
          : onConflict === "skip"
            ? ` on conflict (${ident(key)}) do nothing returning ${ident(key)}::text as k, true as replaced`
            : "";
      const res = await client.query<{ k: string; replaced: boolean }>(`insert into ${ident(tab)} (${cols}) values ${values}${tail}`, params);
      if (onConflict !== "error") replaced.push(...res.rows.filter((r) => r.replaced).map((r) => r.k));
    }
    return replaced;
  }

  async append(tab: TabName, rows: Row[]) {
    if (!rows.length) return;
    await this.write(tab, rows, "error");
  }

  /** Update rows whose key exists, add the rest. Existing rows keep their place in the order. */
  async upsert(tab: TabName, rows: Row[]) {
    if (!rows.length) return;
    await this.write(tab, rows, "update");
  }

  /** Only the matching events, straight from the database (indexed: item_id, batch_id, occurred_at). */
  async queryEvents(q: EventPage): Promise<Row[]> {
    if (isEmptyQuery(q)) return [];
    const params: unknown[] = [];
    const where = eventWhere(q, params, "e");
    const timeCol = q.byRecorded ? "recorded_at" : q.byTime ? "occurred_at" : "";
    let tail = timeCol
      ? ` order by e.${timeCol}${q.newestFirst ? " desc" : ""}, e._seq`
      : ` order by e._seq${q.newestFirst ? " desc" : ""}`;
    if (q.limit !== undefined) tail += ` limit ${Math.max(0, Math.floor(q.limit))}`;
    if (q.offset) tail += ` offset ${Math.max(0, Math.floor(q.offset))}`;
    // My dashboard: the type join can turn a newest-50 index lookup into a sort of
    // everything the recorder ever saved. Try a bounded prefix first. Only use it
    // if it fills the page; otherwise run the exact original query below.
    if (q.byRecorded && q.newestFirst && !q.offset && q.recordedBy?.length === 1 &&
        q.itemTypes?.length && q.limit && q.limit <= 100 && Number.isInteger(q.limit) && where.length === 2) {
      const recentParams: unknown[] = [];
      const recorder = eventWhere({ recordedBy: q.recordedBy }, recentParams, "r");
      const visible = eventWhere({ itemTypes: q.itemTypes }, recentParams, "e");
      const recent = await this.pool.query(
        `select ${EVENT_COLS} from (select r.* from events r${whereSql(recorder)} ` +
        `order by r.recorded_at desc, r._seq limit 200) e${whereSql(visible)}${tail}`, recentParams);
      if (recent.rows.length === q.limit) return recent.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
    }
    // A hub's newest movements ("to or from these hubs", newest first, one page): the OR hides the per-hub
    // time indexes, so a quiet hub scanned the whole table backwards. Read the newest page of each side on its
    // own index, then merge (user 2026-12-21: site slow).
    if (q.anyHubs?.length && timeCol === "occurred_at" && q.newestFirst && q.limit !== undefined && !q.offset) {
      const n = Math.max(0, Math.floor(q.limit));
      const sides = ["hub", "from_hub"].map((col) => {
        const p2: unknown[] = [];
        const w = eventWhere({ ...q, anyHubs: undefined }, p2, "e");
        const hubs = [...new Set(q.anyHubs!)];
        p2.push(hubs.length === 1 ? hubs[0] : hubs);
        w.push(hubs.length === 1 ? `e.${col} = $${p2.length}` : `e.${col} = any($${p2.length})`);
        return { w, p2 };
      });
      // One parameter list: renumber the second side's placeholders after the first's.
      const shift = sides[0].p2.length;
      const second = sides[1].w.map((c) => c.replace(/\$(\d+)/g, (_, d) => `$${Number(d) + shift}`));
      const page = (w: string[]) => `(select ${EVENT_COLS}, e._seq as _s from events e${whereSql(w)} order by e.occurred_at desc, e._seq limit ${n})`;
      const sql =
        `select distinct on (u.occurred_at, u._s) u.* from (${page(sides[0].w)} union all ${page(second)}) u ` +
        `order by u.occurred_at desc, u._s limit ${n}`;
      const res = await this.pool.query(sql, [...sides[0].p2, ...sides[1].p2]);
      return res.rows.map((r: Record<string, unknown>) => {
        delete r._s;
        return this.toRow("events", r);
      });
    }
    const res = await this.pool.query(`select ${EVENT_COLS} from events e${whereSql(where)}${tail}`, params);
    return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
  }

  /**
   * Matching events counted per group, worked out inside the database: from the running totals when the
   * filter and groups allow it (whole hours from the totals, the part-hours at either end from the events),
   * otherwise from the events.
   */
  async countEvents(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]> {
    if (isEmptyQuery(f)) return [];
    const tables = totalsTableFor(f, by);
    const hours = tables ? wholeHours(f.since, f.until) : null;
    const use = tables && hours && !(hours.from && hours.to && hours.from >= hours.to) ? await this.totals.usable() : null;
    if (!tables || !hours || !use?.ready) return this.countRaw(f, by);
    // The totals' copies have fewer rows to add up: all of history not split by day or hour from the all-time
    // copy; whole days of one sender's or receiver's counts from the per-day copies.
    const wholeDays = (h?: string) => h === undefined || h.endsWith("T00");
    const allTime = use.copies && !hours.from && !hours.to && !by.includes("day") && !by.includes("hour");
    const days =
      use.copies && !allTime && !by.includes("hour") && wholeDays(hours.from) && wholeDays(hours.to)
        ? DAY_TABLES.find((t) => [...tables.need].every((c) => t.cols.includes(c)))
        : undefined;
    const parts: Promise<EventCount[]>[] = [
      allTime
        ? this.countTotals({ table: tables.all, by: "all" }, f, by)
        : days
          ? this.countTotals({ table: days.table, by: "day" }, f, by, hours.from?.slice(0, 10), hours.to?.slice(0, 10))
          : this.countTotals({ table: tables.table, by: "hour" }, f, by, hours.from, hours.to),
    ];
    if (hours.from && f.since !== undefined && hourStart(hours.from) !== f.since) {
      parts.push(this.countRaw({ ...f, until: hourStart(hours.from) }, by));
    }
    if (hours.to && f.until !== undefined && hourStart(hours.to) !== f.until) {
      parts.push(this.countRaw({ ...f, since: hourStart(hours.to) }, by));
    }
    const merged = new Map<string, EventCount>();
    for (const part of await Promise.all(parts)) {
      for (const c of part) {
        const key = by.map((d) => c[d]).join("\u0001");
        const have = merged.get(key);
        if (have) have.n += c.n;
        else merged.set(key, { ...c });
      }
    }
    if (!by.length) return [{ n: [...merged.values()].reduce((s, c) => s + c.n, 0) } as EventCount];
    return [...merged.values()].filter((c) => c.n !== 0);
  }

  /**
   * Whole hours [from, to) of a count from an hourly totals table, whole days [from, to) from a per-day copy,
   * or all of an all-time copy (no from / to).
   */
  private async countTotals(
    { table, by: per }: { table: string; by: "hour" | "day" | "all" },
    f: EventFilter,
    by: readonly CountDim[],
    from?: string,
    to?: string,
  ) {
    const col = per === "day" ? "e.day" : "e.hour";
    const params: unknown[] = [];
    const { itemTypes, since: _since, until: _until, ...rest } = f;
    const where = eventWhere(rest, params, "e");
    if (itemTypes) {
      params.push([...new Set(itemTypes)]);
      where.push(`e.item_type = any($${params.length})`);
    }
    if (from) {
      params.push(from);
      where.push(`${col} >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      where.push(`${col} < $${params.length}`);
    }
    const dims = by as readonly Exclude<CountDim, "item_id">[];
    const exprs = dims.map((d) => `${per === "day" && d === "day" ? "e.day" : TOTAL_DIM_SQL[d]} as ${ident(d)}`);
    const sql =
      `select ${[...exprs, "sum(e.n)::bigint as n"].join(", ")} from ${table} e` +
      whereSql(where) +
      (by.length ? ` group by ${by.map((_, i) => i + 1).join(", ")} having sum(e.n) <> 0` : "");
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => {
      const row = { n: Number(r.n ?? 0) } as EventCount;
      for (const d of by) row[d] = r[d] === null || r[d] === undefined ? "" : String(r[d]);
      return row;
    });
  }

  /** Matching events counted per group, straight from the events table. */
  private async countRaw(f: EventFilter, by: readonly CountDim[]): Promise<EventCount[]> {
    if (isEmptyQuery(f)) return [];
    const params: unknown[] = [];
    const where = eventWhere(f, params, "e");
    const needItem = by.includes("item_type");
    const exprs = by.map((d) => `${DIM_SQL[d]} as ${ident(d)}`);
    const sql =
      `select ${[...exprs, "count(*)::int as n"].join(", ")} from events e` +
      (needItem ? " left join items i on i.item_id = e.item_id" : "") +
      whereSql(where) +
      (by.length ? ` group by ${by.map((_, i) => i + 1).join(", ")}` : "");
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => {
      const row = { n: Number(r.n) } as EventCount;
      for (const d of by) row[d] = r[d] === null || r[d] === undefined ? "" : String(r[d]);
      return row;
    });
  }

  /**
   * The newest (or oldest) matching event of each item: from the per-item summaries when one answers the
   * query (see summaryFor), otherwise one index lookup per item.
   */
  async latestPerItem(f: EventFilter, opts: LatestOptions): Promise<Row[]> {
    if (isEmptyQuery(f) || (opts.itemIds && !opts.itemIds.length)) return [];
    // Each item's latest FO check-out (field usage): from fo_checkouts, not by walking back each item's history.
    const fo = opts.by === "time" && !opts.first && isFoCheckout(f) ? foFilter(f) : null;
    // (fo_checkouts' own layout has not changed, so it serves while only fo_use_days is being rebuilt.)
    if (fo && (await this.fo.use()).checkouts) {
      const params: unknown[] = [];
      const outer: string[] = [];
      if (opts.itemIds) {
        params.push([...new Set(opts.itemIds)]);
        outer.push(`x.item_id = any($${params.length})`);
      }
      if (f.itemTypes) {
        params.push([...new Set(f.itemTypes)]);
        outer.push(`${typeSql("x")} = any($${params.length})`);
      }
      const { itemTypes: _t, ...foRest } = fo;
      const where = eventWhere(foRest, params, "c");
      where.unshift("c.item_id = x.item_id");
      const sql =
        `select l.* from items x cross join lateral (select ${EVENT_COLS} from fo_checkouts c ` +
        `join events e on e.event_id = c.event_id${whereSql(where)} order by c.occurred_at desc, c.seq desc limit 1) l` +
        whereSql(outer);
      const res = await this.pool.query(sql, params);
      return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
    }
    // Other kinds the per-item summaries keep (see summaryFor).
    const summary = summaryFor(f, opts);
    if (summary && (await this.summaries.usable())) return this.latestFromSummary(summary, f.itemTypes, opts.itemIds);
    return this.latestRaw(f, opts);
  }


  private async latestFromSummary(
    summary: { kind: LatestKind } | { people: string[] },
    itemTypes: string[] | undefined,
    itemIds: string[] | undefined,
  ): Promise<Row[]> {
    const params: unknown[] = [];
    const outer: string[] = [];
    if (itemIds) {
      params.push([...new Set(itemIds)]);
      outer.push(`x.item_id = any($${params.length})`);
    }
    if (itemTypes) {
      params.push([...new Set(itemTypes)]);
      outer.push(`${typeSql("x")} = any($${params.length})`);
    }
    let sql: string;
    if ("kind" in summary) {
      params.push(summary.kind.kind);
      outer.push(`e.kind = $${params.length}`);
      sql = `select ${EVENT_COLS} from item_latest e join items x on x.item_id = e.item_id${whereSql(outer)}`;
    } else {
      params.push(summary.people);
      outer.push(`p.person_id = any($${params.length})`);
      // The newest row per item is picked on the narrow columns, then its copy of the event is read by row
      // address (ctid; same statement, so the same snapshot) from the pages just scanned.
      sql =
        `select ${EVENT_COLS} from (select distinct on (p.item_id) p.ctid as row from item_person_latest p ` +
        `join items x on x.item_id = p.item_id${whereSql(outer)} order by p.item_id, p.occurred_at desc, p._seq desc) l ` +
        `join item_person_latest e on e.ctid = l.row`;
    }
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
  }

  /** latestPerItem straight from the events: one index lookup per item. */
  private async latestRaw(f: EventFilter, opts: LatestOptions): Promise<Row[]> {
    const params: unknown[] = [];
    const { itemTypes, ...rest } = f;
    const outer: string[] = [];
    if (opts.itemIds) {
      params.push([...new Set(opts.itemIds)]);
      outer.push(`x.item_id = any($${params.length})`);
    }
    if (itemTypes) {
      params.push([...new Set(itemTypes)]);
      outer.push(`${typeSql("x")} = any($${params.length})`);
    }
    const where = eventWhere(rest, params, "e");
    where.unshift("e.item_id = x.item_id");
    const dir = opts.first ? "asc" : "desc";
    const order = opts.by === "time" ? `e.occurred_at ${dir}, e._seq ${dir}` : `e._seq ${dir}`;
    const sql =
      `select l.* from items x cross join lateral (select ${EVENT_COLS} from events e${whereSql(where)} ` +
      `order by ${order} limit 1) l${whereSql(outer)}`;
    const res = await this.pool.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => this.toRow("events", r));
  }

  /** FO check-outs per item, and how long each lasted (until the item next moved, or until `now`). */
  async foUse(f: EventFilter, now: string): Promise<FoUseStats[]> {
    if (isEmptyQuery(f)) return [];
    const fo = foFilter(f);
    // The table is chosen and read in one transaction (FoCheckouts.read), so a rebuild swapping its side copies
    // in meanwhile cannot rename or empty the table between the choice and the query.
    const out = !fo
      ? null
      : await this.fo.read(async (use, db) => {
          const days = wholeDays(fo);
          if (days) {
            if (use.days) return this.foUseDays(db, fo, days, now, LIVE.days, use.spans);
            // While a rebuild fills the side copies: from them once they cover the range (newest days first),
            if (nextCovers(use, days.from)) return this.foUseDays(db, fo, days, now, NEXT.days, false);
            // ...else from the live tables in their older layout, when those still match the events.
            if (use.checkouts) return this.foUseDaysV1(db, fo, days, now);
          }
          if (!use.checkouts) return null;
          // From fo_checkouts: each check-out's next movement was stored when it was saved.
          const params: unknown[] = [];
          const where = eventWhere(fo, params, "c");
          params.push(now);
          const nowP = `$${params.length}`;
          const sql = `
            select c.item_id,
              count(*)::int as uses,
              coalesce(sum(greatest(0, extract(epoch from (coalesce(c.next_at, ${nowP})::timestamptz - c.occurred_at::timestamptz)))), 0)::float8 as secs,
              count(distinct case when c.to_id <> '' then c.to_id else c.to_person end)::int as fos
            from ${LIVE.checkouts} c${whereSql(where)}
            group by c.item_id`;
          return this.foRows(sql, params, db, "checkouts");
        });
    return out ?? this.foUseRaw(f, now);
  }

  /**
   * foUse over whole IST days, from the day totals (fo_use_days) alone: the finished check-outs' stored seconds,
   * plus the time so far of the check-outs still open (kept on the same rows).
   */
  private async foUseDays(
    db: PoolClient,
    f: EventFilter,
    days: { from?: string; to?: string },
    now: string,
    table: string,
    spans: boolean,
  ): Promise<FoUseStats[]> {
    const { since: _s, until: _u, itemTypes, ...rest } = f;
    // Only item types and days: from the few per-item span rows covering the range (fo-spans.ts), when they
    // match the live day rows (`spans`; kept for those only, so never with the side copies).
    const plan = spans && itemTypes && Object.values(rest).every((v) => v === undefined) ? spanPlan(days.from, days.to) : null;
    if (plan && itemTypes) {
      // Spans in range order; each FO counted once, in the first span it used the item in (see fo-spans.ts).
      // Open check-outs (at most one per item) run until now, never below 0, as for the day rows.
      const sql = `
        select u.item_id, sum(u.uses)::int as uses,
          (sum(u.secs) + coalesce(sum(greatest(0, u.open_n * extract(epoch from $4::timestamptz) - u.open_s)) filter (where u.open_n <> 0), 0))::float8 as secs,
          sum(u.pairs - width_bucket(u.start - $3, u.gaps))::int as fos
        from unnest($1::int2[], $2::int[]) as p(lvl, start)
        join fo_use_spans u on u.item_type = any($5) and u.lvl = p.lvl and u.start = p.start
        group by u.item_id having sum(u.uses) > 0`;
      return this.foRows(sql, [plan.lvls, plan.starts, plan.from, now, [...new Set(itemTypes)]], db, "spans");
    }
    const params: unknown[] = [];
    const where: string[] = [];
    // The item's type is kept on each row (the same typeSql of its items row; '' when there is none, which no
    // filter asks for), so the rows of one type over the days come from the (item_type, day) index alone.
    if (itemTypes) {
      params.push([...new Set(itemTypes)]);
      where.push(`c.item_type = any($${params.length})`);
    }
    if (days.from) {
      params.push(days.from);
      where.push(`c.day >= $${params.length}`);
    }
    if (days.to) {
      params.push(days.to);
      where.push(`c.day < $${params.length}`);
    }
    where.push(...eventWhere(rest, params, "c"));
    where.push("c.uses <> 0");
    params.push(now);
    // Finished check-outs: their stored seconds; open ones (at most one per item): from their start until now,
    // never below 0. Both from the same rows, so a save in between cannot lose or double-count a check-out.
    // Summed per item and FO first, then per item (FOs = those groups): two hash aggregates over the index scan
    // in (type, day) order, where count(distinct) would make the planner walk the item index (random reads).
    const sql = `
      select g.item_id, sum(g.uses)::int as uses, (sum(g.secs) + coalesce(sum(g.open), 0))::float8 as secs, count(*)::int as fos
      from (
        select c.item_id, case when c.to_id <> '' then c.to_id else c.to_person end as fo, sum(c.uses) as uses, sum(c.secs) as secs,
          sum(greatest(0, c.open_n * extract(epoch from $${params.length}::timestamptz) - c.open_s)) filter (where c.open_n <> 0) as open
        from ${table} c${whereSql(where)}
        group by 1, 2) g
      group by g.item_id having sum(g.uses) > 0`;
    return this.foRows(sql, params, db, table === NEXT.days ? "next" : "live");
  }

  /**
   * foUseDays from fo_use_days in its first layout (only uses / secs; item_type and the open check-outs not
   * filled yet), as read before that layout changed: item types through items, and the check-outs still open
   * from fo_checkouts. Used while a rebuild brings the day rows to the current layout, so field usage stays
   * fast (instead of reading the raw events) right after a deploy that changed it.
   */
  private async foUseDaysV1(db: PoolClient, f: EventFilter, days: { from?: string; to?: string }, now: string): Promise<FoUseStats[]> {
    const { since: _s, until: _u, ...rest } = f;
    const params: unknown[] = [];
    const where = eventWhere(rest, params, "c");
    if (days.from) {
      params.push(days.from);
      where.push(`c.day >= $${params.length}`);
    }
    if (days.to) {
      params.push(days.to);
      where.push(`c.day < $${params.length}`);
    }
    where.push("c.uses <> 0");
    const openWhere = eventWhere(f, params, "c");
    openWhere.push("c.next_at is null");
    params.push(now);
    // One statement, so both parts see the same snapshot: a check-out closed by a save in between is either
    // still open in both (time until now) or closed in both (its stored duration), never lost or counted twice.
    const sql = `
      with d as (
        select c.item_id, sum(c.uses)::int as uses, sum(c.secs)::float8 as secs,
          count(distinct case when c.to_id <> '' then c.to_id else c.to_person end)::int as fos
        from ${LIVE.days} c${whereSql(where)} group by c.item_id),
      o as (
        select c.item_id, sum(greatest(0, extract(epoch from ($${params.length}::timestamptz - c.occurred_at::timestamptz))))::float8 as secs
        from ${LIVE.checkouts} c${whereSql(openWhere)} group by c.item_id)
      select d.item_id, d.uses, (d.secs + coalesce(o.secs, 0))::float8 as secs, d.fos
      from d left join o on o.item_id = d.item_id where d.uses > 0`;
    return this.foRows(sql, params, db, "v1");
  }

  /** The same numbers straight from the events (while fo_checkouts is rebuilt, or for other filters). */
  private async foUseRaw(f: EventFilter, now: string): Promise<FoUseStats[]> {
    const params: unknown[] = [];
    const where = eventWhere({ ...f, actions: ["check_out"], statuses: ["with_fo"] }, params, "c");
    params.push(now);
    const nowP = `$${params.length}`;
    const sql = `
      select c.item_id,
        count(*)::int as uses,
        coalesce(sum(greatest(0, extract(epoch from (coalesce(nx.occurred_at, ${nowP})::timestamptz - c.occurred_at::timestamptz)))), 0)::float8 as secs,
        count(distinct case when c.to_id <> '' then c.to_id else c.to_person end)::int as fos
      from events c
      left join lateral (
        select n.occurred_at from events n
        where n.item_id = c.item_id and n.action <> 'correct' and (n.occurred_at, n._seq) > (c.occurred_at, c._seq)
        order by n.occurred_at, n._seq limit 1
      ) nx on true
      ${whereSql(where)}
      group by c.item_id`;
    return this.foRows(sql, params, this.pool, "raw");
  }

  private async foRows(sql: string, params: unknown[], db: Pool | PoolClient, source: string): Promise<FoUseStats[]> {
    this.fo.onRead?.(source);
    const res = await db.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => ({
      item_id: String(r.item_id),
      uses: Number(r.uses),
      ms: Number(r.secs) * 1000,
      fos: Number(r.fos),
    }));
  }

  /** The rig field leaderboard (rig-metrics fieldLeaderboard), from the per-rig summaries when they are ready. */
  async fieldBoard(rigIds: string[]): Promise<FieldBoardRow[]> {
    if (!rigIds.length) return [];
    if (await this.summaries.usable()) return readBoard(this.pool, rigIds);
    return this.fieldBoardRaw(rigIds);
  }

  /** The rig field leaderboard replayed from every rig's whole history, in the database. */
  private async fieldBoardRaw(rigIds: string[]): Promise<FieldBoardRow[]> {
    const sql = `
      with steps as (
        select e.item_id, e.occurred_at::timestamptz as t, 0 as src, e._seq as seq,
          case when e.action = 'check_out' and e.status_after in ('with_fo', 'traveling') then 'out'
               when e.action = 'check_out' then 'reset'
               else 'in' end as kind,
          case when e.action = 'check_out' then e.to_id else e.from_id end as person
        from events e
        where e.item_id = any($1)
          and ((e.action = 'check_out' and e.status_after in ('with_fo', 'traveling', 'with_internal'))
            or (e.action = 'receive' and e.status_after = 'in_stock'))
        union all
        select q.item_id, q.recorded_at::timestamptz, 1, q._seq, q.qc_status, ''
        from qc_checks q
        where q.item_id = any($1) and q.qc_status in ('pass', 'fail') and q.recorded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
      ),
      moves as (
        select s.*, lag(kind) over w as prev_kind, lag(person) over w as prev_person
        from steps s where kind in ('out', 'reset', 'in')
        window w as (partition by item_id order by t, src, seq)
      ),
      chain as (
        select item_id, t, src, seq, kind, person from steps where kind <> 'in'
        union all
        select item_id, t, src, seq, 'ret', person from moves
        where kind = 'in' and prev_kind = 'out' and prev_person <> '' and prev_person = person
      ),
      results as (
        select kind, person, lead(kind) over (partition by item_id order by t, src, seq) as next_kind from chain
      )
      select person as person_id,
        count(*) filter (where kind = 'out')::int as checkouts,
        count(*) filter (where kind = 'ret')::int as returned,
        count(*) filter (where kind = 'ret' and next_kind = 'pass')::int as qc_pass,
        count(*) filter (where kind = 'ret' and next_kind = 'fail')::int as qc_fail,
        count(*) filter (where kind = 'ret' and next_kind is null)::int as awaiting
      from results where kind in ('out', 'ret') and person <> ''
      group by person`;
    const res = await this.pool.query(sql, [[...new Set(rigIds)]]);
    return res.rows.map((r: Record<string, unknown>) => ({
      person_id: String(r.person_id),
      checkouts: Number(r.checkouts),
      returned: Number(r.returned),
      qcPass: Number(r.qc_pass),
      qcFail: Number(r.qc_fail),
      awaitingQc: Number(r.awaiting),
    }));
  }

  /**
   * One page of receipts, from the receipt rows the app keeps (receipt-heads.ts); while those are being
   * rebuilt, straight from the events (receiptsFromEvents, same answer, slow).
   */
  async receipts(q: ReceiptQuery): Promise<ReceiptPage> {
    if (!(await this.receiptHeads.usable())) return this.receiptsFromEvents(q);
    const mask = typeMask(q.itemTypes);
    const empty = (l?: string[]) => l !== undefined && l.length === 0;
    if (!mask) return { total: 0, rows: [], groups: [] };
    // A batch's receipt for this login: the row of a visible type with no visible type earlier in the batch.
    // Written as lists of values (not bit tests) so the planner can estimate how many rows match.
    const bits = [1, 2, 4, 8, 16].filter((b) => b & mask);
    const earlier = Array.from({ length: 32 }, (_, e) => e).filter((e) => (e & mask) === 0);
    const head = (a: string) => `${a}.type_bit in (${bits.join(", ")}) and ${a}.earlier in (${earlier.join(", ")})`;
    const nothing = [q.actions, q.anyHubs, q.people, q.names, q.batchIds].some(empty);
    const noGroups = empty(q.pool.batchIds);
    const cols = RECEIPT_GROUP_COLS.map(ident).join(", ");
    const limit = Math.max(0, Math.floor(q.limit));
    const offset = Math.max(0, Math.floor(q.offset));

    /** SQL conditions on receipt_heads (or receipt_groups) `h`; `full` adds those receipt_groups lacks. */
    const conditions = (params: unknown[], full: boolean) => {
      const p = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const f = [head("h")];
      if (q.actions) f.push(`h.action = any(${p(q.actions)})`);
      if (q.anyHubs) {
        const v = p(q.anyHubs);
        f.push(`(h.hub = any(${v}) or h.from_hub = any(${v}))`);
      }
      if (q.people) {
        const v = p(q.people);
        f.push(`(h.from_id = any(${v}) or h.to_id = any(${v}))`);
      }
      if (q.names) {
        const v = p(q.names);
        f.push(`(btrim(h.from_person) = any(${v}) or btrim(h.to_person) = any(${v}))`);
      }
      if (!full) return f;
      if (q.since !== undefined) f.push(`h.occurred_at >= ${p(q.since)}`);
      if (q.until !== undefined) f.push(`h.occurred_at < ${p(q.until)}`);
      if (q.batchIds) f.push(`h.batch_id = any(${p(q.batchIds)})`);
      if (q.notBatchIds?.length) f.push(`not (h.batch_id = any(${p(q.notBatchIds)}))`);
      if (q.text) {
        const v = p(q.text);
        const has = (c: string) => `strpos(lower(${c}), ${v}) > 0`;
        // Item ids: this row's, and (for a batch of several types) those of the batch's other visible types.
        f.push(
          `(${["h.batch_id", "h.from_person", "h.to_person", "h.recorded_by", "h.note"].map(has).join(" or ")}` +
            ` or strpos(h.item_ids, ${v}) > 0` +
            ` or (h.types > 1 and exists (select 1 from receipt_heads x where x.batch_id = h.batch_id` +
            ` and x.type_bit in (${bits.join(", ")}) and x.type_bit <> h.type_bit and strpos(x.item_ids, ${v}) > 0)))`,
        );
      }
      return f;
    };
    const items = `(select sum(x.n) from receipt_heads x where x.batch_id = h.batch_id and x.type_bit in (${bits.join(", ")}))::int as items`;
    const headCols = EVENT_COLS.replace(/\be\./g, "h.");
    const toPage = (rows: Record<string, unknown>[]) => rows.map((r) => ({ head: this.toRow("events", r), items: Number(r.items) }));

    // Filter choices: from receipt_groups, less the receipts left out of the pool (a short list of deleted
    // ones); or, when the pool is a list of batches, from those receipts.
    const groupsRead = async (): Promise<Row[]> => {
      if (noGroups) return [];
      const params: unknown[] = [];
      let sql: string;
      if (q.pool.batchIds) {
        params.push(q.pool.batchIds);
        const not = q.pool.notBatchIds?.length ? ` and not (h.batch_id = any($${params.push(q.pool.notBatchIds)}))` : "";
        sql = `select distinct ${cols} from receipt_heads h where ${head("h")} and h.batch_id = any($1)${not}`;
      } else {
        const out = q.pool.notBatchIds?.length
          ? ` union all select ${cols}, -count(*) from receipt_heads h where ${head("h")} and h.batch_id = any($${params.push(q.pool.notBatchIds)}) group by ${cols}`
          : "";
        sql = `select ${cols} from (select ${cols}, sum(h.n) as n from receipt_groups h where ${head("h")} group by ${cols}${out}) x
               group by ${cols} having sum(n) > 0`;
      }
      const res = await this.pool.query(sql, params);
      return res.rows.map((r: Record<string, unknown>) => Object.fromEntries(RECEIPT_GROUP_COLS.map((c) => [c, String(r[c] ?? "")])));
    };

    const pageRead = async (): Promise<{ total: number; rows: ReceiptPage["rows"] }> => {
      if (nothing) return { total: 0, rows: [] };
      // Text, dates or a list of batches: the matching receipts are found once, then counted and paged.
      if (q.text || q.since !== undefined || q.until !== undefined || q.batchIds) {
        const params: unknown[] = [];
        const where = conditions(params, true);
        // A search first finds the batches whose text (receipt_search, narrow) contains it; the exact test
        // (which field, which item types) is then done on those batches' receipts, looked up by batch id.
        // A search matching very many batches (a letter or two) tests every receipt instead.
        if (q.text) {
          const found = await this.pool.query<{ batch_id: string }>(
            `select distinct s.batch_id from receipt_search s where s.type_bit in (${bits.join(", ")}) and strpos(s.doc, $1) > 0
             limit ${SEARCH_LOOKUP_MAX + 1}`,
            [q.text],
          );
          if (!found.rows.length) return { total: 0, rows: [] };
          if (found.rows.length <= SEARCH_LOOKUP_MAX) where.push(`h.batch_id = any($${params.push(found.rows.map((r) => r.batch_id))})`);
        }
        const res = await this.pool.query<{ total: string; rows: Record<string, unknown>[] }>(
          `with m as materialized (select h.batch_id, h.type_bit, h.occurred_at, h.head_seq from receipt_heads h where ${where.join(" and ")})
           select (select count(*) from m)::text as total,
             (select coalesce(json_agg(r order by r.occurred_at desc, r.head_seq), '[]') from (
               select ${headCols}, h.head_seq, ${items}
               from (select * from m order by occurred_at desc, head_seq limit ${limit} offset ${offset}) k
               join receipt_heads h on h.batch_id = k.batch_id and h.type_bit = k.type_bit) r) as rows`,
          params,
        );
        return { total: Number(res.rows[0].total), rows: toPage(res.rows[0].rows) };
      }
      // Otherwise the count comes from receipt_groups (less the left-out receipts), and the page from the
      // receipts in time order, read from whichever end is nearer.
      const params: unknown[] = [];
      const where = conditions(params, false);
      const not = q.notBatchIds?.length ? `$${params.push(q.notBatchIds)}` : "";
      const totalRes = await this.pool.query<{ n: string }>(
        `select ((select coalesce(sum(h.n), 0) from receipt_groups h where ${where.join(" and ")})` +
          (not ? ` - (select count(*) from receipt_heads h where ${where.join(" and ")} and h.batch_id = any(${not}))` : "") +
          `)::text as n`,
        params,
      );
      const total = Number(totalRes.rows[0].n);
      if (offset >= total || !limit) return { total, rows: [] };
      const back = offset > total / 2;
      const take = back ? Math.min(limit, total - offset) : limit;
      const skip = back ? Math.max(0, total - offset - limit) : offset;
      const order = back ? "occurred_at, head_seq desc" : "occurred_at desc, head_seq";
      const filter = [...where, ...(not ? [`not (h.batch_id = any(${not}))`] : [])].join(" and ");
      const res = await this.pool.query(
        `select ${headCols}, ${items}
         from (select h.batch_id, h.type_bit from receipt_heads h where ${filter} order by ${order} limit ${take} offset ${skip}) k
         join receipt_heads h on h.batch_id = k.batch_id and h.type_bit = k.type_bit
         order by h.occurred_at desc, h.head_seq`,
        params,
      );
      return { total, rows: toPage(res.rows) };
    };

    const [page, groups] = await Promise.all([pageRead(), groupsRead()]);
    return { ...page, groups };
  }

  /**
   * One page of receipts, straight from the events (used until the receipt rows are rebuilt). A batch's head is its first visible event (no visible event of the batch with a
   * lower _seq); index events (batch_id, _seq) keeps that check cheap.
   */
  async receiptsFromEvents(q: ReceiptQuery): Promise<ReceiptPage> {
    const empty = (l?: string[]) => l !== undefined && l.length === 0;
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    const scope = (a: string) => (q.itemTypes ? ` and ${eventWhere({ itemTypes: q.itemTypes }, params, a)[0]}` : "");
    const ids = (cond: string[], l: { batchIds?: string[]; notBatchIds?: string[] }) => {
      if (l.batchIds) cond.push(`h.batch_id = any(${p(l.batchIds)})`);
      if (l.notBatchIds?.length) cond.push(`not (h.batch_id = any(${p(l.notBatchIds)}))`);
    };
    // Parameters are only added for the parts of the SQL that are used (Postgres rejects unused ones).
    const nothing = [q.actions, q.anyHubs, q.people, q.names, q.batchIds].some(empty);
    const noGroups = empty(q.pool.batchIds);
    const where = (c: string[]) => (c.length ? ` where ${c.join(" and ")}` : "");
    const cols = RECEIPT_GROUP_COLS.map((c) => `coalesce(h.${ident(c)}, '') as ${ident(c)}`).join(", ");
    const headScopeE = scope("e");
    const headScopeB = scope("b");
    const f: string[] = [];
    if (!nothing) {
      if (q.actions) f.push(`h.action = any(${p(q.actions)})`);
      if (q.since !== undefined) f.push(`h.occurred_at >= ${p(q.since)}`);
      if (q.until !== undefined) f.push(`h.occurred_at < ${p(q.until)}`);
      if (q.anyHubs) {
        const v = p(q.anyHubs);
        f.push(`(h.hub = any(${v}) or h.from_hub = any(${v}))`);
      }
      if (q.people) {
        const v = p(q.people);
        f.push(`(h.from_id = any(${v}) or h.to_id = any(${v}))`);
      }
      if (q.names) {
        const v = p(q.names);
        f.push(`(btrim(coalesce(h.from_person, '')) = any(${v}) or btrim(coalesce(h.to_person, '')) = any(${v}))`);
      }
      ids(f, q);
      if (q.text) {
        const v = p(q.text);
        const has = (c: string) => `strpos(lower(coalesce(${c}, '')), ${v}) > 0`;
        f.push(
          `(${["h.batch_id", "h.from_person", "h.to_person", "h.recorded_by", "h.note"].map(has).join(" or ")}` +
            ` or exists (select 1 from events x where x.batch_id = h.batch_id${scope("x")} and ${has("x.item_id")}))`,
        );
      }
    }
    const pool: string[] = [];
    if (!noGroups) ids(pool, q.pool);
    const sql = `
      with h as materialized (
        select e.* from events e
        where e.batch_id <> ''${headScopeE}
          and not exists (select 1 from events b where b.batch_id = e.batch_id and b._seq < e._seq${headScopeB})
      )
      select json_build_object(
        'total', ${nothing ? "0" : `(select count(*) from h${where(f)})`},
        'rows', ${nothing ? "'[]'::json" : `(select coalesce(json_agg(r), '[]') from (
          select ${EVENT_COLS.replace(/\be\./g, "h.")},
            (select count(*) from events x where x.batch_id = h.batch_id${scope("x")}) as items
          from h${where(f)} order by h.occurred_at desc, h._seq
          limit ${Math.max(0, Math.floor(q.limit))} offset ${Math.max(0, Math.floor(q.offset))}) r)`},
        'groups', ${noGroups ? "'[]'::json" : `(select coalesce(json_agg(g), '[]') from (
          select distinct ${cols} from h${where(pool)}) g)`}
      ) as out`;
    const res = await this.pool.query<{ out: { total: number; rows: Record<string, unknown>[]; groups: Row[] } }>(sql, params);
    const out = res.rows[0].out;
    return {
      total: Number(out.total),
      rows: out.rows.map((r) => ({ head: this.toRow("events", r), items: Number(r.items) })),
      groups: out.groups,
    };
  }

  async lostAttachments(itemIds: string[]): Promise<Row[]> {
    const wanted = [...new Set(itemIds.filter(Boolean))];
    if (!wanted.length) return [];
    // Inline bodies (old rows) are swapped for a link in SQL, so they never leave the database here.
    const part = (c: "photo" | "pdf") =>
      `case when ${c} like 'data:%' then $2 || attachment_id || '?part=${c}' else ${c} end as ${c}`;
    const res = await this.pool.query(
      `select attachment_id, item_id, recorded_at, recorded_by, recorded_by_name, ${part("photo")}, ${part("pdf")}
         from lost_attachments where item_id = any($1) order by _seq`,
      [wanted, LEGACY_ATTACHMENT_URL],
    );
    return res.rows.map((r) => this.toRow("lost_attachments", r));
  }

  async lostAttachmentBody(attachmentId: string, part: "photo" | "pdf") {
    const res = await this.pool.query<{ item_id: string; body: string }>(
      `select item_id, ${part === "pdf" ? "pdf" : "photo"} as body from lost_attachments where attachment_id = $1`,
      [attachmentId],
    );
    return res.rows[0];
  }

  async getEventsByIds(ids: string[]): Promise<Row[]> {
    const wanted = [...new Set(ids.filter(Boolean))];
    if (!wanted.length) return [];
    const res = await this.pool.query(`select ${EVENT_COLS} from events e where e.event_id = any($1)`, [wanted]);
    const found = new Map<string, Row>();
    for (const r of res.rows) {
      const row = this.toRow("events", r);
      found.set(row.event_id, row);
    }
    return wanted.map((id) => found.get(id)).filter((r): r is Row => r !== undefined);
  }

  async deleteRow(tab: TabName, id: string): Promise<void> {
    const trimmed = id.trim();
    if (!trimmed) return;
    const del = (db: Pool | PoolClient) => db.query(`delete from ${ident(tab)} where ${ident(TABS[tab][0])} = $1`, [trimmed]);
    if (tab === "events") {
      await this.tx(async (client) => {
        await lockEvents(client, [trimmed]);
        const old = await this.eventPlaces(client, [trimmed]);
        // Its item's lock before taking it off the totals (as every event save, see write).
        await lockItems(client, old.map((o) => String(o.item_id ?? "")));
        const before = await eventKeys(client, [trimmed]);
        const totalsBefore = await totalsOf(client, "e.event_id = $1", [trimmed]);
        const batches = await batchesOf(client, "e.event_id = $1", [trimmed]);
        await del(client);
        await refreshFo(client, old);
        await summaries.itemsChanged(client, before.map((r) => r.item_id));
        await refreshBatches(client, batches);
        // Last, like every event save (see write).
        await applyTotalsChange(client, totalsBefore, "false", []);
      });
    } else if (tab === "qc_checks") {
      await this.tx(async (client) => {
        await lockChecks(client, [trimmed]);
        const res = await client.query<{ item_id: string }>("select item_id from qc_checks where check_id = $1", [trimmed]);
        await del(client);
        await summaries.qcChanged(client, res.rows.map((r) => r.item_id));
      });
    } else if (tab === "items") {
      await this.tx((client) => this.itemWrite(client, [trimmed], () => "", async () => void (await del(client))));
    } else {
      await del(this.pool);
    }
  }

  /** Permanent deletion of one item and its history, both or neither (one transaction). */
  async deleteItemAndHistory(itemId: string): Promise<DeleteItemResult> {
    if (!itemId.trim()) throw new Error("An item ID is required.");
    return this.tx(async (client) => {
      const found = await client.query("select 1 from items where item_id = $1", [itemId]);
      if (!found.rowCount) throw new Error("Item not found. Nothing was deleted.");
      // Before reading its events' totals: no save of this item's events runs until the delete commits.
      await lockItems(client, [itemId]);
      const totalsBefore = await totalsOf(client, "e.item_id = $1", [itemId]);
      const batches = await batchesOf(client, "e.item_id = $1", [itemId]);
      const ev = await client.query("delete from events where item_id = $1", [itemId]);
      await foDeleteItem(client, itemId);
      // Lost/broken investigation notes and proof photos belong to the item too ("delete totally").
      await client.query("delete from lost_notes where item_id = $1", [itemId]);
      await client.query("delete from lost_attachments where item_id = $1", [itemId]);
      const it = await client.query("delete from items where item_id = $1", [itemId]);
      await summaries.itemsChanged(client, [itemId]);
      await refreshBatches(client, batches);
      // Last, like every event save (see write).
      await applyTotalsChange(client, totalsBefore, "false", []);
      return { deletedItems: it.rowCount ?? 0, deletedEvents: ev.rowCount ?? 0 };
    });
  }
}

/** The smallest totals table that can answer this count, or null when it needs the events themselves. */
function totalsTableFor(f: EventFilter, by: readonly CountDim[]): { table: string; all: string; need: Set<TotalCol> } | null {
  const need = new Set<TotalCol>();
  for (const [key, value] of Object.entries(f) as [keyof EventFilter, unknown][]) {
    if (value === undefined) continue;
    const cols = FILTER_COLS[key];
    if (!cols) return null;
    for (const c of cols) need.add(c);
  }
  for (const d of by) {
    if (d === "item_id") return null;
    if (d !== "day" && d !== "hour") need.add(d);
  }
  const t = TOTAL_TABLES.find((t) => [...need].every((c) => t.cols.includes(c)));
  return t ? { ...t, need } : null;
}

// Called after inserting the return events and taking the normal movement locks.
// A single stale rig or a simultaneous clear out rolls back the whole transaction.
async function returnToQc(client: PoolClient, items: Row[], t: Row) {
  const result = await client.query(`update items i set status=x.status, current_holder=x.current_holder,
      current_hub=$4, sub_team='', last_event_id=x.last_event_id, updated_at=$5
    from jsonb_to_recordset($1) x(item_id text,status text,current_holder text,last_event_id text), events e
    where x.status in ('in_stock','with_qc') and i.item_id=x.item_id and i.item_type='rig' and i.current_holder=$2 and i.status in ('with_fo','traveling')
      and e.event_id=i.last_event_id and e.item_id=i.item_id and e.status_after=i.status and e.hub=i.current_hub
      and e.action='check_out' and e.to_id=$2 and e.batch_id=($3::jsonb ->> x.item_id)
      and not exists (select 1 from events later where later.item_id=i.item_id and later._seq>e._seq
                      and later.event_id<>x.last_event_id)`,
    [JSON.stringify(items), t.fo_id, t.returnBatches, t.hub, t.returned_at]);
  if (result.rowCount !== items.length) throw new Error('Rig custody changed before QC return.');
  // Preserve issue and handover details while any rig remains with the FO.
  const reset = t.rig_ids ? '' : `prep_at='', prep_by='', ready_at='', ready_by='',
      handover_owner='', handover_name='', hand_at='', hand_by='', issued_at='', issued_by='', issue_batch='',
      confirmed_at='', confirmed_by='',`;
  const ticket = await client.query(`update qc_tracker set rig_ids=$11, release_log=$12, ${reset} returned_at=$7, updated_at=$7, edit_at=$7, edit_reason=$8, edit_count=$9
    where booking_id=$1 and issue_batch=$2 and issued_at=$3 and rig_ids=$4 and fo_id=$5 and hub=$6 and release_log=$13
      and exit_at='' and cancel_at='' and leave_at='' and rigs=$10`,
    [t.booking_id,t.returnBatch,t.returnIssuedAt,t.returnRigs,t.fo_id,t.hub,t.returned_at,t.edit_reason,t.edit_count,t.rigs,t.rig_ids,t.release_log,t.returnLog]);
  if (ticket.rowCount !== 1) throw new Error('Checkout changed before QC return.');
}
