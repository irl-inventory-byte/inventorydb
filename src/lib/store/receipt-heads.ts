import type { Pool, PoolClient } from "pg";
import { TABS } from "../schema";
import { typeSql } from "./event-totals";
import { HoldStats, holdingSaves, logHolds, withHoldStats } from "./hold-saves";
import { REBUILD_LOCKS, nextPieceSize } from "./rebuild-locks";

/**
 * Receipts kept ready, so the Receipts page does not look for the first event of every batch ever saved.
 *
 * `receipt_heads` (db/schema.sql) has one row per batch and item type: the first event of that type in the
 * batch, how many events of that type it has, their item ids, and which types started earlier in the batch.
 * A login sees only some item types, and its receipt of a batch starts at the first event it can see: for the
 * types it sees (a bit mask), that is the row of a seen type with no seen type earlier ((earlier & mask) = 0).
 *
 * The app keeps the rows up to date itself, in the same transaction as every write to events (and to an
 * item's type, which the rows are split by): the batches touched are worked out again from their events.
 * There are no database triggers, since Publish drops them.
 *
 * `receipt_heads_state` says whether the rows can be trusted, like event_totals_state: a write to events
 * behind the app's back (the Supabase copy in move.ts) bumps `gen`, and until a rebuild finishes the page
 * reads the events directly (correct, just slow). A rebuild goes a few hundred batches at a time (pieces sized
 * to hold saves ~0.2 s each); each piece briefly holds saves.
 *
 * Locking: saves lock events and items (ROW EXCLUSIVE, PostgresBackend.tx) and then each batch they touch
 * (an advisory lock per batch, in order), so two saves of the same batch work it out one after the other.
 * A rebuild piece locks events and items (SHARE) instead, so no save runs while it recounts (hold-saves.ts: it
 * first waits for the saves already writing, so new saves don't queue behind a slow one).
 */

type Db = Pool | PoolClient;

/** The bit of each item type ("" = an event whose item is not in the items table). */
export const TYPE_BITS: Record<string, number> = { sd_card: 1, rig: 2, mobile: 4, power_bank: 8, "": 16 };
export const ALL_TYPES_MASK = 31;

/** The bits of a login's visible item types (undefined: every event, also of items not in the items table). */
export function typeMask(itemTypes?: readonly string[]): number {
  if (!itemTypes) return ALL_TYPES_MASK;
  return itemTypes.reduce((m, t) => (t && TYPE_BITS[t] ? m | TYPE_BITS[t] : m), 0);
}

const EVENT_COLUMNS = TABS.events.filter((c) => c !== "batch_id");
const q = (c: string) => `"${c}"`;
const COLS = ["batch_id", "type_bit", "earlier", "types", "n", "head_seq", "item_ids", ...EVENT_COLUMNS];
const TYPE_BIT_SQL = `(case when i.item_id is null then 16 else (case ${typeSql("i")} when 'sd_card' then 1 when 'rig' then 2 when 'mobile' then 4 else 8 end) end)`;

/** The receipt columns the Receipts page's filter lists come from (and counts by): receipt_groups's key. */
export const GROUP_COLS = ["type_bit", "earlier", "action", "from_hub", "hub", "from_id", "to_id", "from_person", "to_person"];

/** receipt_search's text of a row of `g` (see db/schema.sql). */
const DOC_SQL = `concat_ws(chr(1), lower(batch_id), lower(from_person), lower(to_person), lower(recorded_by), lower(note), item_ids)`;

/**
 * One statement that works out the rows of the batches whose events match `evCond` (SQL on events `e`) and
 * whose rows match `rowCond` (SQL on receipt_heads `r`; the same batches): new and changed rows are written,
 * rows of types a batch no longer has are deleted (receipt_search follows row for row), and receipt_groups
 * gets the difference. The old rows are read in the same statement (one snapshot), and receipt_groups is
 * written once, in key order, so two saves never wait for each other's group rows crosswise.
 */
function refreshSql(evCond: string, rowCond: string): string {
  const keys = GROUP_COLS.join(", ");
  const update = COLS.slice(2).map((c) => `${q(c)} = excluded.${q(c)}`).join(", ");
  return `
    with ev as (
      select e.*, ${TYPE_BIT_SQL} as bit
      from events e left join items i on i.item_id = e.item_id
      where e.batch_id <> '' and ${evCond}
    ),
    w as (
      select ev.*, row_number() over (b order by _seq, event_id) as rn, count(*) over b as n,
        string_agg(lower(item_id), chr(1)) over (b order by _seq, event_id rows between unbounded preceding and unbounded following) as item_ids
      from ev window b as (partition by batch_id, bit)
    ),
    g as (
      select w.*, bit as type_bit,
        coalesce(bit_or(bit) over (partition by batch_id order by _seq rows between unbounded preceding and 1 preceding), 0) as earlier,
        count(*) over (partition by batch_id) as types
      from w where rn = 1
    ),
    old as (select r.batch_id, r.${GROUP_COLS.join(", r.")} from receipt_heads r where ${rowCond}),
    up as (
      insert into receipt_heads as r (${COLS.map(q).join(", ")})
      select batch_id, bit, earlier, types, n, _seq, item_ids, ${EVENT_COLUMNS.map(q).join(", ")} from g
      on conflict (batch_id, type_bit) do update set ${update}
      returning 1
    ),
    gone as (
      delete from receipt_heads r where ${rowCond}
        and (r.batch_id, r.type_bit) not in (select batch_id, bit from g)
      returning 1
    ),
    sup as (
      insert into receipt_search as r (batch_id, type_bit, doc)
      select batch_id, bit, ${DOC_SQL} from g
      on conflict (batch_id, type_bit) do update set doc = excluded.doc
      returning 1
    ),
    sgone as (
      delete from receipt_search r where ${rowCond}
        and (r.batch_id, r.type_bit) not in (select batch_id, bit from g)
      returning 1
    ),
    d as (
      select ${keys}, sum(n)::int as n from (
        select ${keys}, -1 as n from old union all select ${keys}, 1 from g
      ) x group by ${keys} having sum(n) <> 0
    )
    insert into receipt_groups as t (${keys}, n)
    select ${keys}, n from d order by ${keys}
    on conflict (${keys}) do update set n = t.n + excluded.n`;
}

/**
 * Work out the rows of these batches again from their events. Call it inside the transaction that writes
 * events (or item types), after the write.
 */
export async function refreshBatches(db: PoolClient, batchIds: Iterable<string>): Promise<void> {
  const ids = [...new Set([...batchIds].filter(Boolean))].sort();
  if (!ids.length) return;
  // One batch at a time per save: a second save of the same batch waits here, then sees the first one's events.
  // 64 lock slots (a batch's slot from its id), so a save touching thousands of batches takes at most 64 locks.
  // Taken one by one in slot order, so two saves never wait for each other's slots crosswise.
  const slots = await db.query<{ s: number }>(
    "select distinct hashtext(b) & 63 as s from unnest($1::text[]) b order by s",
    [ids],
  );
  for (const { s } of slots.rows) await db.query("select pg_advisory_xact_lock($1, $2)", [BATCH_LOCK_CLASS, s]);
  await db.query(refreshSql("e.batch_id = any($1)", "r.batch_id = any($1)"), [ids]);
}

/** The batches of the events matching `cond` (SQL on events `e`). */
export async function batchesOf(db: Db, cond: string, params: unknown[]): Promise<string[]> {
  const res = await db.query<{ batch_id: string }>(`select distinct e.batch_id from events e where ${cond} and e.batch_id <> ''`, params);
  return res.rows.map((r) => r.batch_id);
}

export interface ReceiptHeadsStatus {
  ready: boolean;
  builtAt: string;
  rebuilding: { startedAt: string; done: number; total: number } | null;
  lastError: string;
}

/** One rebuild at a time across server processes; its own key, so other rebuilds run alongside (rebuild-locks.ts). */
const LOCK_KEY = REBUILD_LOCKS.receipts;
/** One save per batch: advisory lock (BATCH_LOCK_CLASS, batch slot), a two-int key apart from the single keys. */
const BATCH_LOCK_CLASS = 815_204_772;
/** Rebuild pieces: batches in the first one, and the time each should hold saves for (ms). */
const PIECE_START = 200;
const PIECE_MS = 200;
/** Differing receipt_groups rows mended per transaction that holds saves (recountGroups). */
const GROUP_FIX_CHUNK = 2000;

/** The batch id `size` batches after `from` (null = from the first), or null when fewer are left. */
async function nextBatchBound(db: Db, from: string | null, size: number): Promise<string | null> {
  const res = await db.query<{ b: string }>(
    `select batch_id as b from events where batch_id ${from === null ? "> ''" : ">= $2"}
     group by batch_id order by batch_id offset $1 limit 1`,
    from === null ? [size] : [size, from],
  );
  return res.rows[0]?.b ?? null;
}

export class ReceiptHeads {
  private rebuildRun: Promise<void> | null = null;
  private progress: ReceiptHeadsStatus["rebuilding"] = null;
  private lastError = "";
  private skipIfReady = true;
  /** Tests only: awaited after each rebuild piece (so a test can see the rebuilds overlap). */
  afterPiece: ((done: number, total: number) => Promise<void>) | null = null;
  /**
   * Tests only: awaited at these steps of a rebuild ("groups": inside the recount of the groups, after the differences are read), so a test can make one fail there.
   */
  atStep: ((step: string) => Promise<void>) | null = null;
  /** Tests only: every rebuild piece this many batches (instead of sized by time), so a few rows make many pieces. */
  pieceSize: number | null = null;

  constructor(private pool: Pool) {}

  async ready(): Promise<boolean> {
    const res = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from receipt_heads_state where id = 1");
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

  async status(): Promise<ReceiptHeadsStatus> {
    let ready = false;
    let builtAt = "";
    try {
      const res = await this.pool.query<{ ok: boolean; built_at: string }>(
        "select gen = built_gen as ok, built_at from receipt_heads_state where id = 1",
      );
      ready = res.rows[0]?.ok === true;
      builtAt = res.rows[0]?.built_at ?? "";
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
    }
    return { ready, builtAt, rebuilding: this.progress, lastError: this.lastError };
  }

  /** The rows no longer match (events were written without updating them): the page stops using them. */
  static async markStale(db: Db): Promise<void> {
    await db.query(
      `insert into receipt_heads_state (id, gen, built_gen) values (1, 2, 0)
       on conflict (id) do update set gen = receipt_heads_state.gen + 1`,
    );
  }

  /** Rebuild every row from the events, in pieces of a few hundred batches. One at a time per process. */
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
      // One rebuild at a time across server processes; one that waited finds the rows ready.
      await lock.query("select pg_advisory_lock($1)", [LOCK_KEY]);
      try {
        const st = await this.pool.query<{ ok: boolean }>("select gen = built_gen as ok from receipt_heads_state where id = 1");
        if (st.rows[0]?.ok && this.skipIfReady) return;
        await this.pool.query("insert into receipt_heads_state (id, gen, built_gen) values (1, 1, 0) on conflict (id) do nothing");
        const gen = Number((await this.pool.query<{ gen: number }>("select gen from receipt_heads_state where id = 1")).rows[0].gen);
        // Pieces go through the batch ids in order, each [from, to) holding saves while it is worked out. They
        // are sized by time, not a fixed count: a batch has anything from one to hundreds of events, and at 15M
        // events 5,000 batches took 3–18 s (saves waited all that time). The next bound is found before the
        // piece, outside the hold (an index-only scan of the batch ids).
        const total = Number(
          (await lock.query<{ n: number }>("select count(distinct batch_id)::int as n from events where batch_id <> ''")).rows[0].n,
        );
        const started = Date.now();
        this.progress = { startedAt: new Date().toISOString(), done: 0, total };
        console.log(`[receipts] rebuilding ${total} batches`);
        let size = this.pieceSize ?? PIECE_START;
        for (let from: string | null = null; ; ) {
          const to = await nextBatchBound(lock, from, size);
          const ms = await this.rebuildPiece(lock, from, to);
          // done === total only after the last piece (afterPiece callers rely on it).
          this.progress.done = to === null ? total : Math.min(total - 1, this.progress.done + size);
          if (this.afterPiece) await this.afterPiece(this.progress.done, total);
          if (to === null) break;
          from = to;
          size = this.pieceSize ?? nextPieceSize(size, ms, PIECE_MS, 10, 20_000);
        }
        await this.recountGroups(lock);
        const done = await this.pool.query(
          "update receipt_heads_state set built_gen = $1, built_at = $2 where id = 1 and gen = $1",
          [gen, new Date().toISOString()],
        );
        this.lastError = done.rowCount ? "" : "Events were changed outside the app during the rebuild; it will run again.";
        logHolds("[receipts]", `rebuilt in ${Math.round((Date.now() - started) / 1000)} s${done.rowCount ? "" : " (stale again)"}`, holdStats);
      } finally {
        await lock.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
      }
    } catch (err) {
      this.lastError = String(err instanceof Error ? err.message : err);
      console.error("[receipts] rebuild failed:", err);
      throw err;
    } finally {
      lock.release();
      this.skipIfReady = true;
    }
  }

  /**
   * receipt_groups made to match receipt_heads again (they stay in step through every save; this makes sure,
   * and drops groups that have no receipts left). Every save changes both in one transaction, so "count of
   * receipt_heads minus receipt_groups" per group does not change while saves go on: it is read in one
   * statement without holding saves, and only the differing groups are mended, in short transactions that
   * hold saves (a few thousand rows each). Recounting while holding saves took ~5 s at 15M events.
   */
  private async recountGroups(client: PoolClient): Promise<void> {
    const keys = GROUP_COLS.join(", ");
    let diff: Record<string, unknown>[];
    let zero: Record<string, unknown>[];
    try {
      await client.query("begin");
      await client.query("set local work_mem = '64MB'");
      const rows = (
        await client.query(
          `select ${keys}, coalesce(w.n, 0) - coalesce(g.n, 0) as n, w.n is null as gone
           from (select ${keys}, count(*)::int as n from receipt_heads group by ${keys}) w
           full join receipt_groups g using (${keys})
           where coalesce(w.n, 0) <> coalesce(g.n, 0) or w.n is null`,
        )
      ).rows;
      diff = rows.filter((r) => Number(r.n) !== 0);
      // Groups with no receipts: brought to 0 above, then dropped if still 0 (a save may have just added one).
      zero = rows.filter((r) => r.gone);
      if (this.atStep) await this.atStep("groups");
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    }
    for (let i = 0; i < diff.length; i += GROUP_FIX_CHUNK) {
      await holdingSaves(client, (c) =>
        c.query(
          `insert into receipt_groups as t (${keys}, n)
           select ${keys}, n from json_populate_recordset(null::receipt_groups, $1) order by ${keys}
           on conflict (${keys}) do update set n = t.n + excluded.n`,
          [JSON.stringify(diff.slice(i, i + GROUP_FIX_CHUNK))],
        ),
      );
    }
    for (let i = 0; i < zero.length; i += GROUP_FIX_CHUNK) {
      await holdingSaves(client, (c) =>
        c.query(
          `delete from receipt_groups g using json_populate_recordset(null::receipt_groups, $1) z
           where ${GROUP_COLS.map((k) => `g.${k} = z.${k}`).join(" and ")} and g.n = 0`,
          [JSON.stringify(zero.slice(i, i + GROUP_FIX_CHUNK))],
        ),
      );
    }
  }

  /**
   * Rows of the batches with ids in [from, to) (null = open). Saves wait meanwhile. Returns how long the work
   * took once saves were held (ms; the wait for the lock is not counted), which sizes the next piece.
   */
  private async rebuildPiece(client: PoolClient, from: string | null, to: string | null): Promise<number> {
    return holdingSaves(client, async (c) => {
      const held = performance.now();
      const params: string[] = [];
      const cond = (col: string) => {
        const k: string[] = [];
        if (from !== null) k.push(`${col} >= $1`);
        if (to !== null) k.push(`${col} < $${from !== null ? 2 : 1}`);
        return k.length ? k.join(" and ") : "true";
      };
      if (from !== null) params.push(from);
      if (to !== null) params.push(to);
      await c.query(refreshSql(cond("e.batch_id"), cond("r.batch_id")), params);
      return performance.now() - held;
    });
  }
}
