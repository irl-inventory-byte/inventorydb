import type { Pool, PoolClient } from "pg";
import { TABS, type Row, type TabName } from "../schema";
import type { SwitchingBackend } from "./switching";
import { EventTotals } from "./event-totals";
import { FoCheckouts } from "./fo-checkouts";
import { ItemSummaries } from "./item-summaries";
import { ReceiptHeads } from "./receipt-heads";

/**
 * Moving the data from Supabase to Replit's database (PostgreSQL) without losing anything.
 *
 * Switch (runMove with switchOver = true):
 *   1. While the app keeps working on Supabase: copy every table, the event history page by page in _seq
 *      order. From the start of this step, event rows edited and items deleted are noted (journal), since a
 *      copy by _seq would not see them again.
 *   2. Saves are held (they wait; nothing is refused or lost) and the ones already running finish. Then the
 *      last changes are copied: every small table again, events added since step 1 (by _seq), and the noted
 *      edits and deletes.
 *   3. Every table is checked: same row count on both sides, and for every table except events the same rows
 *      with the same values. For events: same count and the same highest _seq; if the count differs, every
 *      event id is compared and the difference fixed, then counted again.
 *   4. Only if every check passes: Replit's database is switched on (saved in store_switch), then the held
 *      saves go ahead there. If anything fails, the app stays on Supabase and the held saves go there.
 *
 * Supabase itself is never changed, so it stays as it was at the moment of the switch, as a backup.
 */

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const allTabs = Object.keys(TABS) as TabName[];
const smallTabs: TabName[] = allTabs.filter((t) => t !== "events");

export interface TableReport {
  tab: TabName;
  supabase: number | null; // null: the table does not exist in Supabase (nothing to copy)
  replit: number;
  same: boolean;
  note?: string;
}

export interface MoveJob {
  kind: "copy" | "switch" | "check";
  startedAt: string;
  finishedAt?: string;
  by: string;
  step: string;
  log: string[];
  ok?: boolean;
  error?: string;
  report?: TableReport[];
  heldMs?: number; // how long saves were held during a switch
}

const g = globalThis as unknown as { __moveJob?: MoveJob; __moveRunning?: boolean };

export function currentJob(): MoveJob | undefined {
  return g.__moveJob;
}

function isMissingTable(err: unknown) {
  const msg = String((err as Error)?.message ?? err);
  return /\(404\)|PGRST205|42P01|does not exist|Could not find the table/i.test(msg);
}

export class Mover {
  private job: MoveJob;
  private pool: Pool;

  constructor(
    private sw: SwitchingBackend,
    job: MoveJob,
  ) {
    this.job = job;
    this.pool = sw.pool;
  }

  private say(line: string) {
    const stamp = new Date().toISOString().slice(11, 19);
    this.job.log.push(`${stamp} ${line}`);
    console.log(`[move] ${line}`);
  }

  private step(name: string) {
    this.job.step = name;
    this.say(name);
  }

  // ---- writing into Replit's database ---------------------------------------------------------------

  /** Insert or update rows, keeping Supabase's _seq (so the order of rows stays the same). */
  private async upsertWithSeq(client: Pool | PoolClient, tab: TabName, rows: { row: Row; seq: number }[]) {
    if (!rows.length) return;
    const columns = TABS[tab];
    const cols = [...columns.map(quoteIdent), "_seq"].join(", ");
    const update = [...columns.slice(1).map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`), "_seq = excluded._seq"].join(", ");
    // Same key twice: the later one (higher _seq) wins.
    const byKey = new Map<string, { row: Row; seq: number }>();
    for (const r of rows) byKey.set(r.row[columns[0]], r);
    const list = [...byKey.values()];
    const per = Math.max(1, Math.floor(30_000 / (columns.length + 1)));
    for (let i = 0; i < list.length; i += per) {
      const part = list.slice(i, i + per);
      const params: (string | number)[] = [];
      const values = part
        .map(({ row, seq }) => {
          const cells = columns.map((c) => (params.push(row[c] ?? ""), `$${params.length}`));
          params.push(seq);
          cells.push(`$${params.length}::bigint`);
          return `(${cells.join(", ")})`;
        })
        .join(", ");
      await client.query(
        `insert into ${quoteIdent(tab)} (${cols}) values ${values} on conflict (${quoteIdent(columns[0])}) do update set ${update}`,
        params,
      );
    }
  }

  private async replitCount(tab: TabName): Promise<number> {
    const res = await this.pool.query<{ n: string }>(`select count(*)::text as n from ${quoteIdent(tab)}`);
    return Number(res.rows[0].n);
  }

  private async replitMaxSeq(tab: TabName): Promise<number> {
    const res = await this.pool.query<{ m: string | null }>(`select max(_seq)::text as m from ${quoteIdent(tab)}`);
    return Number(res.rows[0].m ?? 0);
  }

  // ---- copying --------------------------------------------------------------------------------------

  /** All of a table from Supabase, oldest first. null if the table does not exist there. */
  private async readSupabase(tab: TabName): Promise<{ row: Row; seq: number }[] | null> {
    const out: { row: Row; seq: number }[] = [];
    try {
      for (let after = 0; ; ) {
        const page = await this.sw.supabase.exportPage(tab, after);
        out.push(...page);
        if (page.length < 1000) break;
        after = page[page.length - 1].seq;
      }
    } catch (err) {
      if (isMissingTable(err)) return null;
      throw err;
    }
    return out;
  }

  /** Make one small table in Replit's database exactly equal to Supabase's (one transaction). */
  private async copySmallTable(tab: TabName): Promise<{ row: Row; seq: number }[] | null> {
    const source = await this.readSupabase(tab);
    if (source === null) return null;
    const key = TABS[tab][0];
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from ${quoteIdent(tab)} where not (${quoteIdent(key)} = any($1))`, [
        source.map((r) => r.row[key]),
      ]);
      await this.upsertWithSeq(client, tab, source);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return source;
  }

  /** Copies every table except events; returns what was read from Supabase (null: not there). */
  private async copySmallTables(): Promise<Map<TabName, { row: Row; seq: number }[] | null>> {
    const read = new Map<TabName, { row: Row; seq: number }[] | null>();
    // Biggest first, so the big ones don't end up last on one worker.
    const queue = ["qc_checks", "acknowledgments", "items", ...smallTabs].filter(
      (t, i, all) => smallTabs.includes(t as TabName) && all.indexOf(t) === i,
    ) as TabName[];
    const worker = async () => {
      for (let tab = queue.shift(); tab; tab = queue.shift()) {
        const source = await this.copySmallTable(tab);
        read.set(tab, source);
        this.say(source === null ? `${tab}: not in Supabase, skipped` : `${tab}: ${source.length} rows copied`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return read;
  }

  /**
   * Events, page by page in _seq order. Full: every page from the start, and rows in Replit's database that
   * are no longer in Supabase are removed. Otherwise only the rows added after `afterSeq`.
   */
  private async copyEvents(afterSeq = 0): Promise<number> {
    let copied = 0;
    let after = afterSeq;
    let nextLog = 25_000;
    for (;;) {
      const page = await this.sw.supabase.exportPage("events", after);
      if (!page.length) break;
      const last = page[page.length - 1].seq;
      const client = await this.pool.connect();
      try {
        await client.query("begin");
        // Rows in this _seq range that Supabase no longer has.
        await client.query("delete from events where _seq > $1 and _seq <= $2 and not (event_id = any($3))", [
          after,
          last,
          page.map((r) => r.row.event_id),
        ]);
        await this.upsertWithSeq(client, "events", page);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      copied += page.length;
      after = last;
      if (copied >= nextLog) {
        this.say(`events: ${copied.toLocaleString("en-IN")} rows copied so far`);
        nextLog += 25_000;
      }
      if (page.length < 1000) break;
    }
    // Anything after the last Supabase row is not in Supabase (only on a full copy: a delta starts mid-way).
    if (afterSeq === 0) await this.pool.query("delete from events where _seq > $1", [after]);
    return copied;
  }

  /** Make the rows whose `column` is one of `values` equal on both sides (used for noted edits/deletes). */
  private async syncWhere(tab: TabName, column: string, values: string[]) {
    if (!values.length) return;
    const source = await this.sw.supabase.exportWhere(tab, column, values);
    const key = TABS[tab][0];
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `delete from ${quoteIdent(tab)} where ${quoteIdent(column)} = any($1) and not (${quoteIdent(key)} = any($2))`,
        [values, source.map((r) => r.row[key])],
      );
      await this.upsertWithSeq(client, tab, source);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Compare every event id on both sides and fix any difference. Returns how many were fixed. */
  private async reconcileEventIds(): Promise<number> {
    const source = new Set<string>();
    for (let after = 0; ; ) {
      const page = await this.sw.supabase.exportPage("events", after, 1000, ["event_id"]);
      for (const r of page) source.add(r.row.event_id);
      if (page.length < 1000) break;
      after = page[page.length - 1].seq;
    }
    const res = await this.pool.query<{ event_id: string }>("select event_id from events");
    const here = new Set(res.rows.map((r) => r.event_id));
    const missing = [...source].filter((id) => !here.has(id));
    const extra = [...here].filter((id) => !source.has(id));
    if (missing.length) await this.syncWhere("events", "event_id", missing);
    if (extra.length) await this.pool.query("delete from events where event_id = any($1)", [extra]);
    if (missing.length || extra.length) this.say(`events: fixed ${missing.length} missing and ${extra.length} extra rows`);
    return missing.length + extra.length;
  }

  /** New rows added in Replit's database must come after every copied one. */
  private async setSequences() {
    for (const tab of allTabs) {
      await this.pool.query(
        `select setval(pg_get_serial_sequence($1, '_seq'), greatest((select coalesce(max(_seq), 0) from ${quoteIdent(tab)}), 1))`,
        [tab],
      );
    }
  }

  // ---- checking -------------------------------------------------------------------------------------

  /**
   * Row counts on both sides for every table, and for every table except events the same rows with the same
   * values. `fullEvents`: also compare every event row's values (page by page; takes a few minutes).
   */
  private async check(
    fullEvents: boolean,
    alreadyRead?: Map<TabName, { row: Row; seq: number }[] | null>,
  ): Promise<TableReport[]> {
    const report: TableReport[] = [];
    for (const tab of smallTabs) {
      const source = alreadyRead?.has(tab) ? alreadyRead.get(tab)! : await this.readSupabase(tab);
      const replit = await this.replitCount(tab);
      if (source === null) {
        report.push({ tab, supabase: null, replit, same: replit === 0, note: "not in Supabase" });
        continue;
      }
      const key = TABS[tab][0];
      const cols = TABS[tab].map(quoteIdent).join(", ");
      const res = await this.pool.query(`select ${cols} from ${quoteIdent(tab)}`);
      const here = new Map(res.rows.map((r: Record<string, string>) => [r[key], r]));
      let diff = 0;
      for (const { row } of source) {
        const mine = here.get(row[key]);
        if (!mine || TABS[tab].some((c) => (mine[c] ?? "") !== (row[c] ?? ""))) diff++;
      }
      const same = diff === 0 && source.length === replit;
      report.push({ tab, supabase: source.length, replit, same, note: diff ? `${diff} rows differ` : undefined });
    }

    const [supaCount, replitCount] = await Promise.all([this.sw.supabase.exportCount("events"), this.replitCount("events")]);
    let note: string | undefined;
    let same = supaCount === replitCount;
    if (fullEvents) {
      let diff = 0;
      let checked = 0;
      const cols = TABS.events.map(quoteIdent).join(", ");
      for (let after = 0; ; ) {
        const page = await this.sw.supabase.exportPage("events", after);
        if (!page.length) break;
        const last = page[page.length - 1].seq;
        const res = await this.pool.query(`select ${cols} from events where _seq > $1 and _seq <= $2`, [after, last]);
        const here = new Map(res.rows.map((r: Record<string, string>) => [r.event_id, r]));
        for (const { row } of page) {
          const mine = here.get(row.event_id);
          if (!mine || TABS.events.some((c) => (mine[c] ?? "") !== (row[c] ?? ""))) diff++;
        }
        checked += page.length;
        after = last;
        if (page.length < 1000) break;
      }
      note = diff ? `${diff} of ${checked} rows differ` : `all ${checked.toLocaleString("en-IN")} rows compared`;
      same = same && diff === 0;
    }
    report.push({ tab: "events", supabase: supaCount, replit: replitCount, same, note });
    return report;
  }

  // ---- the jobs -------------------------------------------------------------------------------------

  /** Step 1: copy everything while the app keeps working. */
  async copyAll() {
    this.step("Copying every table (the app keeps working)");
    await this.copySmallTables();
    const n = await this.copyEvents(0);
    this.say(`events: ${n.toLocaleString("en-IN")} rows copied`);
  }

  async runCopy() {
    this.sw.journal = null;
    await this.copyAll();
    await this.setSequences();
    this.step("Checking");
    this.job.report = await this.check(false);
  }

  async runCheck() {
    this.step("Comparing every table, including every event row");
    this.job.report = await this.check(true);
  }

  async runSwitch(by: string) {
    if (this.sw.state === "postgres") throw new Error("The app already uses Replit's database.");
    this.sw.journal = { editedEvents: new Set(), deletedItems: new Set() };
    await this.copyAll();

    this.step("Holding new saves and copying the last changes");
    let heldAt = 0;
    try {
      await this.sw.pause();
      heldAt = Date.now();
      const journal = this.sw.journal!;
      const read = await this.copySmallTables();
      const added = await this.copyEvents(await this.replitMaxSeq("events"));
      this.say(`events: ${added} rows added since the first copy`);
      await this.syncWhere("events", "event_id", [...journal.editedEvents]);
      await this.syncWhere("events", "item_id", [...journal.deletedItems]);
      if (journal.editedEvents.size || journal.deletedItems.size) {
        this.say(`events: ${journal.editedEvents.size} edited rows and ${journal.deletedItems.size} deleted items brought over`);
      }

      this.step("Checking every table");
      // Saves are held, so Supabase should not change now: the rows just read are compared with what is
      // in Replit's database, then every table's row count is asked from Supabase again (in case anything
      // outside this app wrote to it meanwhile).
      let report = await this.check(false, read);
      const ev = report.find((r) => r.tab === "events")!;
      if (!ev.same) {
        this.say(`events: ${ev.supabase} in Supabase, ${ev.replit} here, comparing every event id`);
        await this.reconcileEventIds();
        report = await this.check(false, read);
      }
      const recount = await Promise.all(
        report.map(async (r) => (r.supabase === null ? null : this.sw.supabase.exportCount(r.tab))),
      );
      report.forEach((r, i) => {
        if (recount[i] !== null && recount[i] !== r.supabase) {
          r.same = false;
          r.note = `changed in Supabase during the check (${r.supabase} → ${recount[i]})`;
        }
      });
      const [supaMax, replitMax] = await Promise.all([this.lastSupabaseSeq(), this.replitMaxSeq("events")]);
      this.job.report = report;
      const bad = report.filter((r) => !r.same);
      if (bad.length || supaMax !== replitMax) {
        throw new Error(
          `Not switched: ${bad.map((r) => `${r.tab} (Supabase ${r.supabase ?? "-"}, Replit ${r.replit}${r.note ? `, ${r.note}` : ""})`).join("; ") || `last event differs (${supaMax} vs ${replitMax})`}. The app stays on Supabase.`,
        );
      }

      await this.setSequences();
      // Events were copied without their running totals or FO check-out rows: the app rebuilds both before
      // reading from them.
      await EventTotals.markStale(this.pool);
      await FoCheckouts.markStale(this.pool);
      // ...and without their per-item summaries (newest events, rig leaderboard): rebuilt the same way.
      await ItemSummaries.markStale(this.pool);
      // ...and without their receipt rows (Receipts page): rebuilt the same way.
      await ReceiptHeads.markStale(this.pool);
      const total = report.reduce((s, r) => s + r.replit, 0);
      await this.sw.switchTo("postgres", by, `${total} rows copied and checked`);
      this.job.heldMs = Date.now() - heldAt;
      this.step(`Switched to Replit's database. Saves were held for ${(this.job.heldMs / 1000).toFixed(1)} s`);
    } finally {
      this.sw.journal = null;
      this.sw.resume();
      if (heldAt && this.job.heldMs === undefined) this.job.heldMs = Date.now() - heldAt;
    }
  }

  /** The highest _seq of events in Supabase (follows on from the highest one copied here). */
  private async lastSupabaseSeq(): Promise<number> {
    let after = await this.replitMaxSeq("events");
    for (;;) {
      const page = await this.sw.supabase.exportPage("events", after, 1000, ["event_id"]);
      if (!page.length) return after;
      after = page[page.length - 1].seq;
      if (page.length < 1000) return after;
    }
  }
}

/** Start a job in the background (one at a time). Returns false if one is already running. */
export function startJob(sw: SwitchingBackend, kind: MoveJob["kind"], by: string): boolean {
  if (g.__moveRunning) return false;
  g.__moveRunning = true;
  const job: MoveJob = { kind, by, startedAt: new Date().toISOString(), step: "Starting", log: [] };
  g.__moveJob = job;
  const mover = new Mover(sw, job);
  const run = kind === "switch" ? mover.runSwitch(by) : kind === "check" ? mover.runCheck() : mover.runCopy();
  run
    .then(() => {
      job.ok = true;
    })
    .catch((err) => {
      job.ok = false;
      job.error = String((err as Error)?.message ?? err);
      console.error("[move] failed:", err);
    })
    .finally(() => {
      job.finishedAt = new Date().toISOString();
      if (job.ok) job.step = job.kind === "switch" ? job.step : "Done";
      g.__moveRunning = false;
    });
  return true;
}
