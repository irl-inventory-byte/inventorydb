// A server dying in the middle of a kept-table rebuild, against a real Postgres (DATABASE_URL); skipped without
// one. test-rebuild-fail.mts cuts a rebuild short with a thrown error, so the rebuild's own cleanup runs (rollback,
// advisory unlock, connection release). A real crash or restart runs none of it: the database connection just
// goes away in the middle of a piece, Postgres aborts that piece's transaction and frees the rebuild's lock key,
// and anything the rebuild had set up (field usage's side copies) stays behind. Here that is done for real: the
// connection holding the rebuild's lock key (rebuild-locks.ts) is ended with pg_terminate_backend while it is
// inside a piece's transaction (it has written rows), for each of the four rebuilds in turn, with saves flowing
// throughout (new handovers and note edits of old ones, from both "server processes"). Each time this checks:
//  1. the killed rebuild's table is not ready; the other three, still running on the dying process, carry on;
//     after the kill nothing holds its lock key, so the next start gets it straight away; for field usage the
//     side copies an interrupted rebuild leaves behind are indeed there;
//  2. a fresh backend (another pool, as after a restart) starts it again while the others still run; when they
//     have finished they are ready, and the killed table is still not ready (its second start is part way);
//  3. the second start completes and the table is ready; no save failed; no save waited longer than 5 s at any
//     point, the kill included, and saves over 2 s came in at most one separate moment, each printed with the
//     rebuild holds behind it (save-waits.ts: limits, env overrides, and why one slow moment is tolerated);
//  4. every page read (dashboard counts, receipts, field usage, newest event per item, rig leaderboard) shows the
//     same numbers from the rebuilt tables as straight from the events: nothing wrong was left marked ready.
//
// Seeds ~40,000 events in 20,000 batches over 45 days, written straight to the tables (every kept table is
// marked stale). Test rows use ids starting with TK- and are removed at the end.
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts, NEXT } from "../src/lib/store/fo-checkouts";
import { summaryFor } from "../src/lib/store/item-summaries";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import { HoldWatcher, SAVE_PHASE_WAIT_MS, assertSaveWaits, describeHold, longestHold, type TimedSave } from "./save-waits";
import { holdsAdvisoryKey } from "./advisory-key";
import type { EventFilter, LatestOptions } from "../src/lib/store/backend";
import type { Row } from "../src/lib/schema";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuild-kill: skipped (no DATABASE_URL)");
  process.exit(0);
}
const ITEMS = 4000;
const BATCHES = 20_000;
const SAVERS = 3;
/** The killed rebuild's connection is ended during the piece after this many; its second start pauses here too. */
const KILL_AFTER = 2;

// The dying "server process": the first runs of the four rebuilds and half the saves. Its connections can be
// ended under it while checked out; a real server would be gone, here the error is only logged (createPool gives
// every connection an error listener, so the process keeps running; test-pool-errors.mts checks that).
const poolA = createPool(process.env.DATABASE_URL);
// Only backends of this pool are ever ended (never the dev app's or another test run's on the same server).
const poolAPids = new Set<number>();
poolA.on("connect", (client) => {
  client.query<{ pid: number }>("select pg_backend_pid() as pid").then(
    (res) => void poolAPids.add(res.rows[0].pid),
    () => undefined,
  );
});
// The fresh one (as after a restart): the second start of the killed rebuild, the other saves, page reads, and
// the test's own queries.
const pool = createPool(process.env.DATABASE_URL);
/** Which rebuilds hold saves, and for how long (its own connection, outside both pools: never killed). */
const watcher = new HoldWatcher(process.env.DATABASE_URL);
const a = new PostgresBackend(poolA);
const b = new PostgresBackend(pool);
// Pages are read through a third that never starts a rebuild of its own (a stale read normally starts one).
const r = new PostgresBackend(pool);
for (const kept of [r.totals, r.summaries, r.receiptHeads, r.fo]) {
  (kept as unknown as { rebuild: () => Promise<void> }).rebuild = () => Promise.resolve();
}

const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (row: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The seeded rigs (item_type rig: k % 4 = 1). */
const RIGS = Array.from({ length: ITEMS / 4 }, (_, i) => `TK-I${i * 4 + 1}`);

async function cleanup() {
  await pool.query("delete from events where event_id like 'TK-%'");
  await pool.query("delete from items where item_id like 'TK-%'");
}

async function markAllStale() {
  await EventTotals.markStale(pool);
  await ItemSummaries.markStale(pool);
  await ReceiptHeads.markStale(pool);
  await FoCheckouts.markStale(pool);
}

async function seed() {
  await pool.query(
    `insert into items (item_id, item_type, status, current_hub)
     select 'TK-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k % 4 + 1], 'in_stock', 'TK-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'TK-E' || bt || '-' || j, 'TK-B' || lpad(bt::text, 6, '0'), 'TK-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha TK', 'TK-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'tk@example.com', '', '', 'TK-P' || bt % 7, 'TK-HUB0'
     from generate_series(1, ${BATCHES}) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-10-20T00:00:00+05:30' + bt * interval '194 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await markAllStale();
  await pool.query("analyze events, items");
}

/** A new check-out of 1–3 test items (events, then the items: the same two transactions as a handover). */
async function newHandover(db: PostgresBackend, k: number) {
  const batch = `TK-N${k}-${Date.now()}`;
  const ids = [...new Set(Array.from({ length: 1 + (k % 3) }, (_, i) => `TK-I${((k * 7 + i * 13) % ITEMS) + 1}`))];
  const at = nowIst();
  const events: Row[] = ids.map((id, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: id, action: "check_out", from_person: "Hub",
    to_person: "Asha TK", hub: "TK-HUB", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "tk@example.com", note: "", from_id: "", to_id: "TK-P1", from_hub: "TK-HUB0",
  }));
  await db.append("events", events);
  // Whole rows, as the app writes them (an upsert replaces the row: a missing item_type would stop a rig being one).
  const items = (await pool.query("select * from items where item_id = any($1)", [ids])).rows.map(text);
  const byId = new Map(items.map((row) => [row.item_id, row]));
  await db.upsert("items", ids.map((id, i) => ({ ...byId.get(id)!, status: "with_fo", current_holder: "TK-P1", last_event_id: events[i].event_id, updated_at: at })));
}

/** A note edit of a whole seeded handover (as the Receipts page does): field usage is recomputed from its time on. */
async function editOld(db: PostgresBackend, k: number) {
  const batch = `TK-B${String(1 + ((k * 7919) % BATCHES)).padStart(6, "0")}`;
  const events = (await pool.query("select * from events where batch_id = $1", [batch])).rows.map(text);
  await db.upsert("events", events.map((e) => ({ ...e, note: `edited ${k}` })));
}

interface Kept {
  rebuild: (opts?: { force?: boolean }) => Promise<void>;
  ready: () => Promise<boolean>;
  afterPiece: ((done: number, total: number) => Promise<void>) | null;
}
type Kind = "totals" | "summaries" | "receipts" | "fieldUsage";
const KINDS: Kind[] = ["totals", "summaries", "receipts", "fieldUsage"];
const NAMES: Record<Kind, string> = { totals: "event totals", summaries: "item summaries", receipts: "receipts", fieldUsage: "field usage" };
const KEYS: Record<Kind, number> = {
  totals: REBUILD_LOCKS.eventTotals,
  summaries: REBUILD_LOCKS.itemSummaries,
  receipts: REBUILD_LOCKS.receipts,
  fieldUsage: REBUILD_LOCKS.foCheckouts,
};
const kept = (db: PostgresBackend, kind: Kind): Kept =>
  ({ totals: db.totals, summaries: db.summaries, receipts: db.receiptHeads, fieldUsage: db.fo })[kind] as unknown as Kept;
const allHooks = () => [a, b].flatMap((db) => KINDS.map((k) => kept(db, k)));

/** Ready for reads; the event totals also with their copies filled. */
async function isReady(db: PostgresBackend, kind: Kind): Promise<boolean> {
  if (!(await kept(db, kind).ready())) return false;
  return kind !== "totals" || (await db.totals.status()).copiesBuilt;
}

/**
 * The backend of this (scratch) database holding a single-bigint advisory lock (any key: classid and
 * objid put back together, see advisory-key.ts). Advisory locks are per database: the dev app or another test run on the same server can hold the
 * same key in its own database, and must never be picked.
 */
async function holderOf(key: number, db: Pool = pool): Promise<number | null> {
  const res = await db.query<{ pid: number }>(
    `select pid from pg_locks where ${holdsAdvisoryKey("$1::bigint")} and granted
       and database = (select oid from pg_database where datname = current_database())`,
    [key],
  );
  return res.rows[0]?.pid ?? null;
}

/**
 * Ends backend `pid` once it is inside a transaction that has written rows (a rebuild piece part way), as a crash
 * would: no rollback, unlock or release runs on it. Resolves when the backend is gone.
 */
async function killMidPiece(pid: number): Promise<{ query: string }> {
  if (!poolAPids.has(pid)) throw new Error(`backend ${pid} is not a connection of the dying test pool; not ending it`);
  const deadline = performance.now() + SAVE_PHASE_WAIT_MS;
  for (;;) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for backend ${pid} to be inside a piece`);
    const res = await pool.query<{ query: string; killed: boolean }>(
      `select query, pg_terminate_backend(pid) as killed from pg_stat_activity
       where pid = $1 and datname = current_database() and backend_xid is not null
         and state in ('active', 'idle in transaction')`,
      [pid],
    );
    if (res.rows[0]?.killed) {
      while ((await pool.query("select 1 from pg_stat_activity where pid = $1", [pid])).rowCount) {
        if (performance.now() > deadline) throw new Error(`backend ${pid} did not go away`);
        await sleep(5);
      }
      return { query: res.rows[0].query.replace(/\s+/g, " ").trim().slice(0, 80) };
    }
    if (!(await pool.query("select 1 from pg_stat_activity where pid = $1", [pid])).rowCount) {
      throw new Error(`backend ${pid} ended before it could be killed inside a piece`);
    }
    await sleep(2);
  }
}

const since30 = (() => {
  const d = new Date(Date.now() + IST - 30 * 86_400_000).toISOString().slice(0, 10);
  return `${d}T00:00:00+05:30`;
})();
const sortJson = (rows: unknown[]) => rows.map((x) => JSON.stringify(x)).sort();
/** Newest/first event per item and per person: reads the item summaries answer when ready (checked below). */
const LATEST: [string, EventFilter, LatestOptions][] = [
  ["newest event per item", {}, { by: "time" }],
  ["newest recorded event per item", {}, { by: "seq" }],
  ["newest event per item for one FO", { people: ["TK-P1"] }, { by: "time" }],
];
for (const [name, f, o] of LATEST) assert.ok(summaryFor(f, o), `${name} is read from the item summaries when they are ready`);
const latestIds = (rows: Row[]) => rows.filter((e) => e.item_id.startsWith("TK-")).map((e) => `${e.item_id}>${e.event_id}`).sort();
/** What the dashboard, the Receipts page and field usage show, as stable values to compare. */
async function readPages(now: string): Promise<Record<string, unknown>> {
  const p = await r.receipts({ pool: { batchIds: [] }, limit: 50, offset: 0 });
  return {
    "dashboard all-time counts": sortJson(await r.countEvents({}, ["action"])),
    "dashboard 30-day counts": sortJson(await r.countEvents({ since: since30, actions: ["check_out", "receive"] }, ["item_type", "action"])),
    "receipts page": { total: p.total, rows: p.rows.map((h) => `${h.head.batch_id}|${h.items}`) },
    "field usage": sortJson((await r.foUse({ since: since30 }, now)).filter((u) => u.item_id.startsWith("TK-"))),
    ...Object.fromEntries(await Promise.all(LATEST.map(async ([name, f, o]) => [name, latestIds(await r.latestPerItem(f, o))]))),
    "rig field leaderboard": sortJson(await r.fieldBoard(RIGS)),
  };
}


/** Waits until `cond` holds (polled), failing after SAVE_PHASE_WAIT_MS. */
async function until(cond: () => boolean, what: string) {
  const deadline = performance.now() + SAVE_PHASE_WAIT_MS;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await sleep(10);
  }
}

interface AfterKill {
  query: string;
  ready: boolean;
  lockFree: boolean;
  sideCopiesLeft: boolean;
  othersRunning: number;
}

async function scenario(killed: Kind) {
  const label = NAMES[killed];
  await markAllStale();
  const others = KINDS.filter((k) => k !== killed);
  watcher.reset();
  const pieces: Record<Kind, number> = { totals: 0, summaries: 0, receipts: 0, fieldUsage: 0 };
  const ended = new Set<Kind>();
  let kill: Promise<{ query: string }> | null = null;
  let retryPieces = 0;
  let retryEnded = false;
  let atOthersDone: { others: Record<string, boolean>; killedReady: boolean } | null = null;

  // First runs, all on `a` (the dying process). Once the others have got KILL_AFTER pieces in (so it dies while
  // they run), the killed one's connection is ended during its next piece; the others then pause there until the
  // second start has got as far too.
  for (const k of KINDS) {
    kept(a, k).afterPiece = async () => {
      pieces[k]++;
      if (pieces[k] !== KILL_AFTER) return;
      if (k === killed) {
        await until(() => others.every((o) => ended.has(o) || pieces[o] >= KILL_AFTER), "the others to reach the kill piece");
        const pid = await holderOf(KEYS[killed]);
        assert.ok(pid, `${label}: a backend holds its rebuild key while it runs`);
        kill = killMidPiece(pid);
        kill.catch(() => undefined);
        return;
      }
      await until(() => retryEnded || retryPieces >= KILL_AFTER, `the second start of ${label} to get going`);
    };
  }
  // The second start, on `b` (the fresh process): it pauses after KILL_AFTER pieces until the others are done,
  // and notes what is ready then.
  kept(b, killed).afterPiece = async () => {
    retryPieces++;
    if (retryPieces !== KILL_AFTER) return;
    await until(() => others.every((o) => ended.has(o)), "the other rebuilds to finish");
    const o: Record<string, boolean> = {};
    for (const k of others) o[NAMES[k]] = await isReady(b, k);
    atOthersDone = { others: o, killedReady: await kept(b, killed).ready() };
  };

  const saves: TimedSave[] = [];
  const errors: string[] = [];
  let stop = false;
  const t0 = performance.now();
  const savers = Array.from({ length: SAVERS }, async (_, s) => {
    for (let k = s; !stop; k += SAVERS) {
      const kind = k % 2 ? "edit" : "new";
      const db = k % 2 ? a : b;
      const start = performance.now();
      try {
        await (kind === "new" ? newHandover(db, k) : editOld(db, k));
      } catch (err) {
        errors.push(`${kind}: ${msg(err)}`);
      }
      saves.push({ kind, start, ms: performance.now() - start });
      await sleep(20);
    }
  });

  let died = "";
  let retryError = "";
  let afterKill: AfterKill | null = null;
  const firstRuns = KINDS.map((k) =>
    kept(a, k).rebuild({ force: true }).then(
      () => {
        ended.add(k);
        return k === killed ? `${label}: the first run finished although its connection was to be killed` : "";
      },
      async (err) => {
        ended.add(k);
        if (k !== killed) return `${NAMES[k]}: ${msg(err)}`;
        died = msg(err);
        const { query } = await (kill ?? Promise.reject(new Error(`${label} failed before the kill: ${died}`)));
        // What the next start finds: Postgres has rolled the piece back and freed the key; nothing else was undone.
        const probe = await pool.connect();
        let lockFree = false;
        try {
          lockFree = (await probe.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [KEYS[killed]])).rows[0].ok;
          if (lockFree) await probe.query("select pg_advisory_unlock($1)", [KEYS[killed]]);
        } finally {
          probe.release();
        }
        const side = await pool.query<{ left: boolean }>(
          `select next_gen <> 0 and to_regclass('${NEXT.checkouts}') is not null and to_regclass('${NEXT.days}') is not null as left
           from fo_checkouts_state where id = 1`,
        );
        afterKill = {
          query,
          ready: await kept(b, killed).ready(),
          lockFree,
          sideCopiesLeft: side.rows[0]?.left === true,
          othersRunning: others.filter((o) => !ended.has(o)).length,
        };
        // As usable() does on the next read in the restarted server: not ready, so start a rebuild.
        await kept(b, killed).rebuild().catch((e) => (retryError = msg(e)));
        retryEnded = true;
        return "";
      },
    ),
  );
  let unexpected: string[];
  try {
    unexpected = (await Promise.all(firstRuns)).filter(Boolean);
    await until(() => retryEnded, `the second start of ${label} to finish`);
  } finally {
    stop = true;
    await Promise.all(savers);
    for (const h of allHooks()) h.afterPiece = null;
  }

  assert.deepEqual(unexpected, [], `the other rebuilds finished without an error (${label} killed)`);
  const ak = afterKill as AfterKill | null;
  assert.ok(ak, `${label}: its connection was killed part way and the first run failed (${died})`);
  assert.equal(ak.ready, false, `${label} is not marked ready after its connection was killed mid-piece`);
  assert.ok(ak.lockFree, `${label}'s rebuild key is free right after the kill (the next start is not blocked)`);
  if (killed === "fieldUsage") assert.ok(ak.sideCopiesLeft, "field usage's side copies are left behind by the killed rebuild");
  assert.equal(ak.othersRunning, others.length, `the other three were still running when ${label} was killed`);
  const at = atOthersDone as { others: Record<string, boolean>; killedReady: boolean } | null;
  assert.ok(at, `${label}'s second start was still part way when the other three finished`);
  for (const [name, ok] of Object.entries(at.others)) assert.ok(ok, `${name} ready once its rebuild finished (${label} killed)`);
  assert.equal(at.killedReady, false, `${label} still not ready while its second start is part way`);
  assert.equal(retryError, "", `${label}'s second start finished without an error`);
  for (const k of KINDS) assert.ok(await isReady(b, k), `${NAMES[k]} ready at the end (${label} killed)`);
  if (killed === "fieldUsage") {
    const side = await pool.query<{ left: boolean }>("select next_gen <> 0 as left from fo_checkouts_state where id = 1");
    assert.equal(side.rows[0]?.left, false, "field usage's side copies were swapped in by the second start");
  }
  assert.deepEqual(errors, [], `saves failed while ${label} was killed and run again`);

  const ms = saves.map((s) => s.ms).sort((x, y) => x - y);
  const worst = saves.reduce((w, s) => (s.ms > w.ms ? s : w));
  const holds = watcher.list();
  const longest = longestHold(holds);
  console.log(
    `     ${label} killed during "${ak.query}" after ${KILL_AFTER} pieces, started again: ${saves.length} saves in ` +
      `${Math.round(performance.now() - t0)} ms, median ${Math.round(ms[Math.floor(ms.length / 2)])} ms, ` +
      `max ${Math.round(worst.ms)} ms (${worst.kind}); longest hold: ${longest ? describeHold(longest) : "none seen"}`,
  );
  assert.ok(saves.length >= 10, `saves kept coming while ${label} was killed and run again: ${saves.length}`);
  assertSaveWaits(saves, holds, `${label} killed`);

  // Nothing wrong marked ready: the rebuilt tables show what the events show.
  const now = nowIst();
  const fromTables = await readPages(now);
  await markAllStale();
  const fromEvents = await readPages(now);
  for (const name of Object.keys(fromEvents)) {
    assert.deepEqual(fromTables[name], fromEvents[name], `${name}: same from the rebuilt tables as from the events (${label} killed)`);
  }
  console.log(`ok   ${label} killed mid-piece: not ready, key free; started again by a fresh backend it finished right`);
}

/**
 * The same rebuild key held in another database on this server (as the dev app's own rebuild would be) is not
 * picked by holderOf, refused by killMidPiece, and its backend stays alive.
 */
async function otherDatabaseIgnored() {
  const other = `${(await pool.query<{ d: string }>("select current_database() as d")).rows[0].d}_other`.slice(0, 63);
  const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
  await pool.query(`drop database if exists ${q(other)} with (force)`);
  await pool.query(`create database ${q(other)}`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${other}`;
  const outside = createPool(url.toString());
  const client = await outside.connect();
  try {
    const key = KEYS.totals;
    await client.query("select pg_advisory_lock($1)", [key]);
    const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    assert.equal(await holderOf(key), null, "a rebuild key held in another database is not this test's");
    await assert.rejects(killMidPiece(pid), /not a connection of the dying test pool/);
    // Even past the pool check, the end query only matches this database's backends.
    const ended = await pool.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where pid = $1 and datname = current_database()`,
      [pid],
    );
    assert.equal(ended.rowCount, 0, "the end query does not match another database's backend");
    assert.equal((await client.query<{ ok: number }>("select 1 as ok")).rows[0].ok, 1, "the other database's backend is alive");
    console.log("ok   a rebuild key held in another database is ignored and its backend left alone");
  } finally {
    client.release();
    await outside.end().catch(() => undefined);
    await pool.query(`drop database if exists ${q(other)} with (force)`);
  }
}

try {
  await watcher.start();
  await otherDatabaseIgnored();
  await cleanup();
  await seed();
  console.log(`ok   seeded ${BATCHES * 2} events in ${BATCHES} batches`);
  for (const k of KINDS) await scenario(k);
} finally {
  for (const h of allHooks()) h.afterPiece = null;
  await cleanup().catch((err) => console.error(`test-rebuild-kill: cleanup failed: ${err.message}`));
  await markAllStale().catch(() => undefined);
  await poolA.end().catch(() => undefined);
  await watcher.stop();
  await pool.end();
}
console.log("test-rebuild-kill: all passed");
