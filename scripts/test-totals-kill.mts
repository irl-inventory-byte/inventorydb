// A server dying while the event totals' copies are filled or mended, against a real Postgres (DATABASE_URL);
// skipped without one. test-rebuild-kill.mts kills each full rebuild part way; the event totals also do work under
// the same recount key outside a full rebuild: the first fill of the all-time / per-day copies (fillCopies) and the
// copies' repairs of the regular check (checkRecent). Both write their differences in short transactions; a fill,
// or a repair bigger than one transaction (FIX_CHUNK), marks the copies not built first, so pages add up the hourly
// rows until the last piece. Here the connection holding the recount key is ended with pg_terminate_backend inside
// one of those writing transactions (after its insert, before its commit), as a crash would end it, with saves
// flowing throughout (new handovers and note edits of old ones). Each time this checks:
//  1. the killed transaction left nothing behind: a multi-piece fill / repair is part way (the copies differ from the
//     hourly rows by less than before, never by anything new) and the copies are still marked not built; a repair
//     that fits one transaction left the copies exactly as before the check and still in use; the key is free;
//  2. meanwhile the dashboard counts equal the events (all-time, per day, per person, per hub);
//  3. a fresh backend (another pool, as after a restart) runs the fill / repair again and it completes: copies
//     built, equal to the hourly rows, and the hourly rows equal to the events;
//  4. no save failed or waited longer than 5 s, saves over 2 s came in at most one separate moment (each printed
//     with the recount holds behind it; save-waits.ts: limits, env overrides, and why one is tolerated), and
//     the dashboard counts equal the events at the end.
//
// Seeds ~6,000 events over the last 10 days, written straight to the tables. Test rows use ids starting with TC-
// and are removed at the end.
import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { DAY_TABLES, EventTotals, FIX_CHUNK, TOTAL_TABLES } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import type { CountDim, EventFilter } from "../src/lib/store/backend";
import type { Row } from "../src/lib/schema";
import { totalsCopiesMatch, totalsMatchEvents } from "./kept-table-checks.js";
import { HoldWatcher, SAVE_PHASE_WAIT_MS, assertSaveWaits, describeHold, longestHold, type TimedSave } from "./save-waits";
import { holdsAdvisoryKey } from "./advisory-key";

if (!process.env.DATABASE_URL) {
  console.log("test-totals-kill: skipped (no DATABASE_URL)");
  process.exit(0);
}
const ITEMS = 600;
const BATCHES = 3000;
const SAVERS = 3;
/** Rows per write transaction in the multi-piece runs, so a fill or repair takes many of them. */
const SMALL_CHUNK = 10;
const KEY = REBUILD_LOCKS.eventTotals;

// The fresh "server process" (as after a restart): saves, page reads, the second runs and the test's own queries.
const pool = createPool(process.env.DATABASE_URL);
/** Which recounts hold saves, and for how long (its own connection, outside both pools: never killed). */
const watcher = new HoldWatcher(process.env.DATABASE_URL);
const a = new PostgresBackend(pool);
// Pages are read through backends that never start background work of their own (a read normally may).
const quiet = (db: PostgresBackend) =>
  Object.assign(db.totals, {
    rebuild: () => Promise.resolve(),
    fillCopies: () => Promise.resolve(),
    startDueCheck: () => null,
    pruneZeroRows: () => Promise.resolve(0),
  });
quiet(a);
const r = new PostgresBackend(pool);
quiet(r);
// The same counts straight from the events (totals never used).
const raw = new PostgresBackend(pool);
raw.totals.usable = async () => ({ ready: false, copies: false });

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const dayIst = (ago: number) => new Date(Date.now() + IST - ago * 86_400_000).toISOString().slice(0, 10);
const text = (row: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const COPY_TABLES = [...TOTAL_TABLES.map((t) => t.all), ...DAY_TABLES.map((t) => t.table)];

async function cleanup() {
  await pool.query("delete from events where event_id like 'TC-%'");
  await pool.query("delete from items where item_id like 'TC-%'");
}

async function seed() {
  await pool.query(
    `insert into items (item_id, item_type, status, current_hub)
     select 'TC-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k % 4 + 1], 'in_stock', 'TC-HUB' || k % 3
     from generate_series(1, ${ITEMS}) k`,
  );
  // 10 days up to about now, so the regular check's last two days hold many groups too.
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TC-E' || bt || '-' || j, 'TC-B' || lpad(bt::text, 6, '0'), 'TC-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TC', 'TC-HUB' || bt % 3,
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tc' || bt % 5 || '@example.com', '',
       'TC-F' || bt % 11, 'TC-P' || bt % 13, 'TC-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((now() - interval '10 days' + bt * interval '280 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await EventTotals.markStale(pool);
  await ItemSummaries.markStale(pool);
  await ReceiptHeads.markStale(pool);
  await FoCheckouts.markStale(pool);
  await pool.query("analyze events, items");
  const b = new PostgresBackend(pool);
  await Promise.all([
    b.totals.rebuild({ force: true }),
    b.summaries.rebuild({ force: true }),
    b.receiptHeads.rebuild({ force: true }),
    b.fo.rebuild({ force: true }),
  ]);
  assert.ok((await b.totals.status()).copiesBuilt, "copies built after the first rebuild");
}

/** A new check-out of 1–3 test items (events, then the items: the same two transactions as a handover). */
async function newHandover(k: number) {
  const batch = `TC-N${k}-${Date.now()}`;
  const ids = [...new Set(Array.from({ length: 1 + (k % 3) }, (_, i) => `TC-I${((k * 7 + i * 13) % ITEMS) + 1}`))];
  const at = nowIst();
  const events: Row[] = ids.map((id, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: id, action: "check_out", from_person: "Hub",
    to_person: "Asha TC", hub: "TC-HUB1", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "tc@example.com", note: "", from_id: "TC-F1", to_id: `TC-P${k % 13}`, from_hub: "TC-HUB0",
  }));
  await a.append("events", events);
  const items = (await pool.query("select * from items where item_id = any($1)", [ids])).rows.map(text);
  const byId = new Map(items.map((row) => [row.item_id, row]));
  await a.upsert("items", ids.map((id, i) => ({ ...byId.get(id)!, status: "with_fo", current_holder: "TC-P1", last_event_id: events[i].event_id, updated_at: at })));
}

/** A note edit of a whole seeded handover (as the Receipts page does): its events leave and re-enter the totals. */
async function editOld(k: number) {
  const batch = `TC-B${String(1 + ((k * 7919) % BATCHES)).padStart(6, "0")}`;
  const events = (await pool.query("select * from events where batch_id = $1", [batch])).rows.map(text);
  await a.upsert("events", events.map((e) => ({ ...e, note: `edited ${k}` })));
}

/** Saves running alongside, which the test can pause (to compare pages with events at one moment). */
function startSaves() {
  const times: TimedSave[] = [];
  const errors: string[] = [];
  let stop = false;
  let paused = false;
  let inFlight = 0;
  const savers = Array.from({ length: SAVERS }, async (_, s) => {
    for (let k = s; !stop; k += SAVERS) {
      if (paused) {
        await sleep(10);
        continue;
      }
      const kind = k % 2 ? "edit" : "new";
      inFlight++;
      const start = performance.now();
      try {
        await (kind === "new" ? newHandover(k) : editOld(k));
      } catch (err) {
        errors.push(`${kind}: ${msg(err)}`);
      } finally {
        inFlight--;
      }
      times.push({ kind, start, ms: performance.now() - start });
      await sleep(20);
    }
  });
  return {
    times,
    errors,
    async pause() {
      paused = true;
      while (inFlight > 0) await sleep(5);
    },
    resume() {
      paused = false;
    },
    async stop() {
      stop = true;
      await Promise.all(savers);
    },
  };
}

/**
 * Every copy's difference from its hourly rows added up (copy minus hourly, per group that differs), in one
 * statement (one snapshot). A save moves a copy and its hourly table alike, so saves never change it.
 */
async function copyDrift(): Promise<string[]> {
  const copies = [
    ...TOTAL_TABLES.map((t) => ({ source: t.table, table: t.all, day: false, cols: t.cols })),
    ...DAY_TABLES.map((t) => ({ source: "event_totals", table: t.table, day: true, cols: t.cols })),
  ];
  const parts = copies.map(({ source, table, day, cols }) => {
    const list = [...(day ? ["day"] : []), ...cols].join(", ");
    const sel = [...(day ? ["substr(hour, 1, 10) as day"] : []), ...cols].join(", ");
    return `select '${table}' as t, concat_ws('|', ${list}) as k, (coalesce(a.n, 0) - coalesce(h.n, 0))::text as d
            from (select ${sel}, sum(n)::bigint as n from ${source} group by ${list}) h
            full join (select ${list}, n::bigint as n from ${table}) a using (${list})
            where coalesce(a.n, 0) <> coalesce(h.n, 0)`;
  });
  const res = await pool.query<{ t: string; k: string; d: string }>(`select * from (${parts.join(" union all ")}) x`);
  return res.rows.map((x) => `${x.t}:${x.k}=${x.d}`).sort();
}

const copiesBuilt = async () =>
  (await pool.query<{ ok: boolean }>("select copies_built as ok from event_totals_state where id = 1")).rows[0]?.ok === true;

async function keyFree(): Promise<boolean> {
  const probe = await pool.connect();
  try {
    const ok = (await probe.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [KEY])).rows[0].ok;
    if (ok) await probe.query("select pg_advisory_unlock($1)", [KEY]);
    return ok;
  } finally {
    probe.release();
  }
}

const since30 = `${dayIst(30)}T00:00:00+05:30`;
const COUNTS: [string, EventFilter, CountDim[]][] = [
  ["all-time by action", {}, ["action"]],
  ["all-time by hub", {}, ["hub", "item_type"]],
  ["30 days by item type and action", { since: since30, actions: ["check_out", "receive"] }, ["item_type", "action"]],
  ["30 days per receiver", { since: since30 }, ["to_id", "to_person"]],
  ["30 days per sender, per day", { since: since30 }, ["from_id", "from_person", "day"]],
];
const sortJson = (rows: unknown[]) => rows.map((x) => JSON.stringify(x)).sort();

/** Dashboard counts (from the copies or the hourly rows, whichever pages use now) equal the events. Saves paused. */
async function pagesRight(label: string) {
  for (const [name, f, by] of COUNTS) {
    const shown = sortJson(await r.countEvents(f, by));
    assert.ok(shown.length > 0, `${label}: ${name} has rows`);
    assert.deepEqual(shown, sortJson(await raw.countEvents(f, by)), `${label}: ${name} the same as straight from the events`);
  }
}

/**
 * A dying "server process": its own pool and EventTotals. The connection holding the recount key is ended (as a
 * crash ends it: no rollback, unlock or release runs) inside a transaction writing differences, right after its
 * insert and before its commit, once `afterCommits` such transactions have committed.
 */
function dyingProcess(afterCommits: number) {
  const dying = createPool(process.env.DATABASE_URL!);
  // A real server would be gone; here the dead connection's error is only noted.
  dying.on("connect", (client) => client.on("error", () => undefined));
  const state = { commits: 0, killed: null as null | { query: string; xid: boolean } };
  const watch = (client: PoolClient) => {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    let writing = false;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      // pool.query() (callback style) is only used for reads and the state row: passed straight through.
      if (typeof args[args.length - 1] === "function") return query(...args);
      const sql = typeof args[0] === "string" ? args[0].replace(/\s+/g, " ").trim() : "";
      if (sql === "commit" && writing) {
        writing = false;
        const out = await query(...args);
        state.commits++;
        return out;
      }
      if (sql === "rollback") writing = false;
      const out = await query(...args);
      if (/^insert into event_totals\w* .*json_to_recordset/.test(sql)) {
        writing = true;
        if (!state.killed && state.commits >= afterCommits) {
          const pid = (client as unknown as { processID: number }).processID;
          const held = await pool.query<{ ok: boolean }>(
            `select true as ok from pg_locks where ${holdsAdvisoryKey("$1::bigint")} and granted and pid = $2`,
            [KEY, pid],
          );
          assert.ok(held.rows[0]?.ok, "the writing connection is the one holding the recount key");
          const res = await pool.query<{ xid: boolean; killed: boolean }>(
            "select backend_xid is not null as xid, pg_terminate_backend(pid) as killed from pg_stat_activity where pid = $1",
            [pid],
          );
          assert.ok(res.rows[0]?.killed, "the recount key's connection was ended");
          const deadline = performance.now() + SAVE_PHASE_WAIT_MS;
          while ((await pool.query("select 1 from pg_stat_activity where pid = $1", [pid])).rowCount) {
            if (performance.now() > deadline) throw new Error(`backend ${pid} did not go away`);
            await sleep(5);
          }
          state.killed = { query: sql.slice(0, 60), xid: res.rows[0].xid };
        }
      }
      return out;
    };
  };
  const wrapped = new Proxy(dying, {
    get(t, p) {
      if (p === "connect") {
        return async () => {
          const c = await t.connect();
          if (!(c as unknown as { watched?: boolean }).watched) {
            (c as unknown as { watched?: boolean }).watched = true;
            watch(c);
          }
          return c;
        };
      }
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as Pool;
  return { totals: new EventTotals(wrapped), state, end: () => dying.end().catch(() => undefined) };
}

/**
 * One crash: `prepare` sets up what the dying process's `run` finds to do (saves paused), then saves flow while it
 * runs and is killed inside its write `afterCommits` + 1; `after` checks what it left; a fresh EventTotals runs
 * `again`; at the end the copies, the hourly rows and the pages equal the events.
 */
async function scenario(opts: {
  label: string;
  chunk: number;
  afterCommits: number;
  prepare: () => Promise<void>;
  run: (t: EventTotals) => Promise<unknown>;
  after: (before: string[], left: string[]) => Promise<void>;
  again: (t: EventTotals) => Promise<unknown>;
  /** Pages after the kill equal the events (false: they show what they showed before the run; see `after`). */
  pagesRightAfterKill?: boolean;
}) {
  const { label } = opts;
  watcher.reset();
  const saves = startSaves();
  const t0 = performance.now();
  const chunk = FIX_CHUNK.rows;
  const proc = dyingProcess(opts.afterCommits);
  try {
    await saves.pause();
    await opts.prepare();
    const before = await copyDrift();
    assert.ok(before.length > 0, `${label}: the copies differ from the hourly rows before the run`);
    saves.resume();
    FIX_CHUNK.rows = opts.chunk;
    let died = "";
    await opts.run(proc.totals).then(
      () => assert.fail(`${label}: the run finished although its connection was to be killed`),
      (err) => (died = msg(err)),
    );
    FIX_CHUNK.rows = chunk;
    const killed = proc.state.killed;
    assert.ok(killed, `${label}: killed inside a write (the run failed with: ${died})`);
    assert.ok(killed.xid, `${label}: the killed transaction had written rows`);
    assert.ok(await keyFree(), `${label}: the recount key is free right after the kill`);

    // What pages see meanwhile (saves paused, so pages and events are read at one moment).
    await sleep(200); // saves go on with the kill's aftermath for a moment
    await saves.pause();
    const left = await copyDrift();
    await opts.after(before, left);
    if (opts.pagesRightAfterKill !== false) await pagesRight(`${label}, after the kill`);
    saves.resume();

    // A fresh backend (as after a restart) runs it again while saves go on.
    await opts.again(new EventTotals(pool));
    await sleep(200);
    await saves.pause();
    assert.ok(await copiesBuilt(), `${label}: copies built after the second run`);
    assert.deepEqual(await copyDrift(), [], `${label}: copies equal the hourly rows after the second run`);
    await totalsCopiesMatch(pool, label);
    await totalsMatchEvents(pool, label);
    await pagesRight(`${label}, after the second run`);
  } finally {
    FIX_CHUNK.rows = chunk;
    await saves.stop();
    await proc.end();
  }
  assert.deepEqual(saves.errors, [], `saves failed (${label})`);
  const ms = saves.times.map((s) => s.ms).sort((x, y) => x - y);
  const worst = saves.times.reduce((w, s) => (s.ms > w.ms ? s : w));
  const holds = watcher.list();
  const longest = longestHold(holds);
  console.log(
    `     ${label}: killed during "${proc.state.killed?.query}" after ${opts.afterCommits} committed writes; ` +
      `${saves.times.length} saves in ${Math.round(performance.now() - t0)} ms, median ${Math.round(ms[Math.floor(ms.length / 2)])} ms, ` +
      `max ${Math.round(worst.ms)} ms (${worst.kind}); longest hold: ${longest ? describeHold(longest) : "none seen"}`,
  );
  assert.ok(saves.times.length >= 10, `saves kept coming (${label}): ${saves.times.length}`);
  assertSaveWaits(saves.times, holds, label);
}

/** Part way: what is left differs by less than before, and only in groups that differed, by the same amounts. */
function partWay(label: string, before: string[], left: string[]) {
  assert.ok(left.length > 0, `${label}: the copies are still part-mended after the kill (${left.length} groups left)`);
  assert.ok(left.length < before.length, `${label}: the committed writes before the kill stayed (${left.length} of ${before.length} groups left)`);
  const was = new Set(before);
  assert.deepEqual(left.filter((x) => !was.has(x)), [], `${label}: the killed write left nothing behind (no new or changed differences)`);
}

/**
 * Breaks copy rows (n + 1) for a repair to find: of each all-time copy, and of each per-day copy's last two days
 * (where the regular check looks); `limit` rows of each, or all of them.
 */
async function breakCopies(limit?: number) {
  const rows = (t: string, where: string) => `ctid in (select ctid from ${t} where ${where}${limit ? ` limit ${limit}` : ""})`;
  for (const t of TOTAL_TABLES) await pool.query(`update ${t.all} set n = n + 1 where ${rows(t.all, "true")}`);
  for (const t of DAY_TABLES) await pool.query(`update ${t.table} set n = n + 1 where ${rows(t.table, "day >= $1")}`, [dayIst(1)]);
}

try {
  await watcher.start();
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches over 10 days`);

  // 1. The first fill of the copies (here: emptied, as when they are added), many short transactions.
  await scenario({
    label: "copies fill",
    chunk: SMALL_CHUNK,
    afterCommits: 3,
    prepare: async () => {
      await pool.query("update event_totals_state set copies_built = false where id = 1");
      for (const t of COPY_TABLES) await pool.query(`delete from ${t}`);
    },
    run: (t) => t.fillCopies(),
    after: async (before, left) => {
      partWay("copies fill", before, left);
      assert.equal(await copiesBuilt(), false, "copies fill: copies still marked not built after the kill (pages add up the hourly rows)");
    },
    again: (t) => t.fillCopies(),
  });
  console.log("ok   copies fill killed part way: still not built, pages right; a fresh backend's fill completed");

  // 2. A repair bigger than one transaction: the copies are switched off, then written in many short ones.
  await scenario({
    label: "multi-piece repair",
    chunk: SMALL_CHUNK,
    afterCommits: 2,
    prepare: () => breakCopies(),
    run: async (t) => {
      assert.ok(await copiesBuilt(), "copies in use before the repair");
      return t.checkRecent();
    },
    after: async (before, left) => {
      partWay("multi-piece repair", before, left);
      assert.equal(await copiesBuilt(), false, "multi-piece repair: copies still marked not built after the kill (pages add up the hourly rows)");
      const days = left.filter((x) => DAY_TABLES.some((t) => x.startsWith(`${t.table}:`)));
      assert.ok(days.length > 0, "multi-piece repair: recent per-day rows still wrong, for the next regular check to find");
    },
    again: async (t) => assert.deepEqual(await t.checkRecent(), [], "no hour to recount when only copies are wrong"),
  });
  console.log("ok   multi-piece repair killed part way: copies off, pages right; a fresh backend's repair completed");

  // 3. A repair that fits one transaction (the usual case): written and marked together, so a kill undoes it all.
  await scenario({
    label: "one-piece repair",
    chunk: FIX_CHUNK.rows,
    afterCommits: 0,
    prepare: () => breakCopies(1),
    run: (t) => t.checkRecent(),
    // Pages keep counting from the copies, so they show the numbers they showed before the check (left = before).
    pagesRightAfterKill: false,
    after: async (before, left) => {
      assert.deepEqual(left, before, "one-piece repair: the copies are exactly as before the check (the kill undid every write)");
      assert.equal(await copiesBuilt(), true, "one-piece repair: copies still in use (never switched off)");
    },
    again: async (t) => assert.deepEqual(await t.checkRecent(), [], "no hour to recount when only copies are wrong"),
  });
  console.log("ok   one-piece repair killed inside its write: nothing applied, copies still in use; a fresh backend's repair completed");
} finally {
  await cleanup().catch((err) => console.error(`test-totals-kill: cleanup failed: ${err.message}`));
  await EventTotals.markStale(pool).catch(() => undefined);
  await watcher.stop();
  await pool.end();
}
console.log("test-totals-kill: all passed");
