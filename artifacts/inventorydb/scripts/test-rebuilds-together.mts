// All four kept-table rebuilds at once (event totals, item summaries, receipts, field usage), against a real
// Postgres (DATABASE_URL); skipped without one. After a fresh database (publishing) every kept table is stale and
// the four rebuilds run side by side (each has its own lock key, rebuild-locks.ts). Each must use only one
// connection of the small pool (createPool), so page reads (dashboard counts, receipts, field usage, newest
// events per item) still get connections and finish within their usual time.
//
// Checked in two phases:
//  1. A save in flight (another connection writing events and the items' summaries) makes every rebuild wait
//     part way, holding whatever connections it has. All four then hold their rebuild lock, the pool must have
//     only four connections out, and page reads must come back as fast as with nothing running.
//  2. The save ends and the rebuilds run to completion side by side, while page reads keep being timed.
// At the end every table is ready again and the pages show the same numbers as before.
//
// "As fast as usual" is three times the usual time plus 300 ms. A shared-disk stall during a rebuild piece can
// slow one round of page reads past that just as it slows one save, so (as for saves, save-waits.ts) slow reads
// are grouped into moments and each is printed with what the rebuilds were doing then (their transactions and
// wait events); one slow moment per phase is tolerated, within a hard limit (PAGE_LIMITS). Rebuilds that hog
// the pool or hold page reads make every round slow, which still fails.
// Test rows use ids starting with TT- and are removed at the end.
import assert from "node:assert/strict";
import pg from "pg";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import { ItemSummaries } from "../src/lib/store/item-summaries";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import type { Row } from "../src/lib/schema";
import {
  HoldWatcher,
  PAGE_BOUND_SLACK_MS,
  PAGE_LIMITS,
  PAGE_PHASE1_ROUNDS,
  PAGE_PHASE_MAX_MS,
  PAGE_PHASES,
  PAGE_READ_TIMEOUT_MS,
  assertPhaseSpan,
  assertReadWaits,
  type TimedSave,
} from "./save-waits";
import { holdsAdvisoryKey } from "./advisory-key";

if (!process.env.DATABASE_URL) {
  console.log("test-rebuilds-together: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // the server process that rebuilds
// Pages are read through a second "server process" that never starts a rebuild of its own (a stale read normally
// starts one in the background), so the usual read times are measured with nothing else running.
const r = new PostgresBackend(pool);
for (const kept of [r.totals, r.summaries, r.receiptHeads, r.fo]) {
  (kept as unknown as { rebuild: () => Promise<void> }).rebuild = () => Promise.resolve();
}
const POOL_MAX = (pool as unknown as { options: { max: number } }).options.max;
const ITEM_LOCK_SPACE = 815_204; // item-summaries.ts: per-item lock taken by saves and summary rebuild pieces

const IST = 5.5 * 3600_000;
const DAYS = 45;
const ITEMS = 60;
const istDay = (daysAgo: number) => new Date(Date.now() + IST - daysAgo * 86_400_000).toISOString().slice(0, 10);
const TYPES = ["sd_card", "rig", "mobile", "power_bank"];
const PEOPLE = ["TT-P1", "TT-P2", "TT-P3", "TT-P4"];

function seedRows(): { items: Row[]; events: Row[] } {
  const items: Row[] = [];
  for (let i = 0; i < ITEMS; i++) {
    items.push({ item_id: `TT-I${i}`, item_type: TYPES[i % TYPES.length], status: "in_stock", current_hub: "TT-HUB" });
  }
  const events: Row[] = [];
  let n = 0;
  for (let d = DAYS; d >= 0; d--) {
    const day = istDay(d);
    // A few handovers a day, each a batch of five items, alternating check-outs to an FO and receipts back.
    for (let b = 0; b < 4; b++) {
      const out = (d + b) % 2 === 0;
      const person = PEOPLE[(d + b) % PEOPLE.length];
      const hour = String(8 + b * 2).padStart(2, "0");
      for (let k = 0; k < 5; k++) {
        const item = `TT-I${(b * 5 + k + d * 7) % ITEMS}`;
        const at = `${day}T${hour}:${String(k * 3).padStart(2, "0")}:00+05:30`;
        events.push({
          event_id: `TT-E${n++}`, batch_id: `TT-B${d}-${b}`, item_id: item,
          action: out ? "check_out" : "receive",
          from_person: out ? "Hub TT" : `FO ${person}`, to_person: out ? `FO ${person}` : "Hub TT",
          from_id: out ? "" : person, to_id: out ? person : "",
          hub: "TT-HUB", from_hub: "TT-HUB0", status_after: out ? "with_fo" : "in_stock",
          occurred_at: at, recorded_at: at, recorded_by: "TT@Example.com", note: "",
        });
      }
    }
  }
  return { items, events };
}

async function cleanup() {
  const items = await pool.query("select item_id from items where item_id like 'TT-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TT-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
}

const now = `${istDay(0)}T23:00:00+05:30`;
const since30 = `${istDay(30)}T00:00:00+05:30`;
/** What the dashboard and the Receipts page read, as a stable text to compare. */
const PAGES: [string, () => Promise<unknown>][] = [
  ["dashboard all-time counts", async () => sortJson(await r.countEvents({}, ["action"]))],
  ["dashboard 30-day counts", async () => sortJson(await r.countEvents({ since: since30, actions: ["check_out", "receive"] }, ["item_type", "action"]))],
  ["receipts page", async () => {
    const p = await r.receipts({ pool: { batchIds: [] }, limit: 50, offset: 0 });
    return { total: p.total, rows: p.rows.map((h) => `${h.head.batch_id}|${h.items}`) };
  }],
  ["field usage", async () => sortJson((await r.foUse({ since: since30 }, now)).filter((u) => u.item_id.startsWith("TT-")))],
  ["newest event per item", async () => (await r.latestPerItem({ since: since30 }, { by: "time" })).filter((e) => e.item_id.startsWith("TT-")).map((e) => e.event_id).sort()],
];
const sortJson = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();

const ms = () => performance.now();
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
function within<T>(p: Promise<T>, limit: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: no answer within ${limit} ms`)), limit);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Every page read once, all at the same time (as several people loading pages); each one's start and time in ms. */
async function readPages(limit: number): Promise<{ times: number[]; starts: number[]; results: unknown[] }> {
  const out = await Promise.all(
    PAGES.map(async ([name, read]) => {
      const t = ms();
      const result = await within(read(), limit, name);
      return { start: t, t: ms() - t, result };
    }),
  );
  return { times: out.map((o) => o.t), starts: out.map((o) => o.start), results: out.map((o) => o.result) };
}

const PAGES_LIMIT_TEXT = `${PAGE_LIMITS.momentsAllowed} slow moment of up to ${PAGE_LIMITS.momentMs} ms, no read over its bound + ${PAGE_LIMITS.limitExtraMs} ms`;
const inUse = () => pool.totalCount - pool.idleCount;

const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
// What the rebuilds are doing (every transaction of theirs, holding saves or not), on a connection of its own.
const watcher = new HoldWatcher(process.env.DATABASE_URL, { rebuildWork: true });
let blocking = false;
try {
  await cleanup();
  const { items, events } = seedRows();
  await a.append("items", items);
  for (let i = 0; i < events.length; i += 200) await a.append("events", events.slice(i, i + 200));
  console.log(`ok   seeded ${events.length} events over ${DAYS + 1} days`);

  // As after a fresh database: every kept table is stale (pages read the events until its rebuild is done).
  await EventTotals.markStale(pool);
  await ItemSummaries.markStale(pool);
  await ReceiptHeads.markStale(pool);
  await FoCheckouts.markStale(pool);

  // Each page read's usual time with all four stale and nothing else running (the best of three rounds).
  const want = (await readPages(30_000)).results;
  const usual = PAGES.map(() => Infinity);
  for (let round = 0; round < 3; round++) {
    const { times, results } = await readPages(30_000);
    assert.deepEqual(results, want, "page reads are repeatable");
    times.forEach((t, i) => (usual[i] = Math.min(usual[i], t)));
  }
  // "Within the usual time": three times as long plus 300 ms of slack for a shared test machine.
  const bound = usual.map((t) => Math.round(t * 3 + PAGE_BOUND_SLACK_MS));
  console.log(`ok   usual page read times: ${PAGES.map(([n], i) => `${n} ${Math.round(usual[i])} ms`).join(", ")}`);
  // Each timed read, named with its usual time; boundOf finds its page's bound again.
  const pageOf = new Map<string, number>(PAGES.map(([n], i) => [`${n} (usual ${Math.round(usual[i])} ms)`, i]));
  const kindOf = [...pageOf.keys()];
  const boundOf = (r: TimedSave) => bound[pageOf.get(r.kind)!];
  const record = (into: TimedSave[], { times, starts }: { times: number[]; starts: number[] }) =>
    times.forEach((t, i) => into.push({ kind: kindOf[i], start: starts[i], ms: t }));
  await watcher.start();
  assert.equal(inUse(), 0, "no pool connection out before the rebuilds start");

  // Phase 1: a save in flight, on its own connection (as from another server process): it has events and items
  // locked for writing (so every rebuild piece that holds saves waits) and every item's summary lock (so the item
  // summaries rebuild waits at its first piece, as behind a save of those items).
  await blocker.connect();
  await blocker.query("begin");
  await blocker.query("lock table events, items in row exclusive mode");
  await blocker.query(
    `select pg_advisory_xact_lock(${ITEM_LOCK_SPACE}, h) from (
       select distinct hashtext(x) as h from (select item_id as x from events union select item_id from items
                                              union select item_id from qc_checks) ids where x <> '' order by 1 offset 0) s`,
  );
  blocking = true;

  const rebuilds = {
    eventTotals: a.totals.rebuild(),
    itemSummaries: a.summaries.rebuild(),
    receipts: a.receiptHeads.rebuild(),
    foCheckouts: a.fo.rebuild(),
  };
  const failures: string[] = [];
  const settled = Promise.all(
    Object.entries(rebuilds).map(([name, p]) => p.catch((err) => failures.push(`${name}: ${err instanceof Error ? err.message : err}`))),
  );

  // Wait until all four hold their rebuild lock and are each waiting for the save.
  const keys = Object.values(REBUILD_LOCKS);
  const waitingState = async () => {
    const res = await blocker.query<{ held: number; share: number; item: number }>(
      `select count(*) filter (where ${holdsAdvisoryKey("any($1::bigint[])")} and granted)::int as held,
              count(*) filter (where locktype = 'relation' and not granted and mode = 'ShareLock'
                                and relation = 'events'::regclass)::int as share,
              count(*) filter (where locktype = 'advisory' and not granted and objsubid = 2
                                and classid::bigint = $2)::int as item
       from pg_locks where database = (select oid from pg_database where datname = current_database())`,
      [keys, ITEM_LOCK_SPACE],
    );
    return res.rows[0];
  };
  const deadline = Date.now() + 30_000;
  let st = await waitingState();
  // Item summaries wait for an item lock; event totals, receipts and field usage wait for the save to end (polling
  // pg_locks on their lock connection, then a SHARE request on events). Started = it reports progress (receipts and
  // field usage: with no piece done yet).
  const waitingFirstPiece = (r: { rebuilding: { done: number } | null }) => r.rebuilding !== null && r.rebuilding.done === 0;
  const allWaiting = async () => {
    st = await waitingState();
    return (
      st.held === keys.length &&
      st.item >= 1 &&
      (await a.totals.status()).rebuilding !== null &&
      waitingFirstPiece(await a.receiptHeads.status()) &&
      waitingFirstPiece(await a.fo.status())
    );
  };
  while (!(await allWaiting())) {
    assert.ok(Date.now() < deadline, `the four rebuilds did not all start and wait for the save: ${JSON.stringify(st)}`);
    await sleep(50);
    st = await waitingState();
  }
  // Sampled for a second (event totals polls and retries meanwhile): never more than one connection per rebuild.
  let out = 0;
  for (let i = 0; i < 40; i++) {
    out = Math.max(out, inUse());
    await sleep(25);
  }
  assert.ok(await allWaiting(), `rebuilds still waiting for the save: ${JSON.stringify(st)}`);
  assert.ok(
    out <= keys.length,
    `the four rebuilds hold ${out} pool connections (at most one each, ${keys.length}); pool max ${POOL_MAX}`,
  );
  console.log(`ok   all four rebuilds running at once hold ${out} of ${POOL_MAX} pool connections`);

  // Page reads still get connections and come back as fast as usual.
  const phase1: TimedSave[] = [];
  for (let round = 0; round < PAGE_PHASE1_ROUNDS; round++) {
    const read = await readPages(PAGE_READ_TIMEOUT_MS);
    assert.deepEqual(read.results, want, "pages show the same numbers while the rebuilds wait");
    record(phase1, read);
  }
  // The limits were checked against PAGE_PHASES (back-to-back rounds, no sleeps): refuse a loop that drifted.
  assertPhaseSpan(PAGE_PHASES[0], PAGES.length, phase1);
  assertReadWaits(phase1, watcher.list(), boundOf, "while all four rebuilds waited for the save");
  assert.equal(inUse(), out, "page reads gave their connections back");
  console.log("ok   page reads came back within their usual time while all four rebuilds held their connections");

  // Phase 2: the save ends; the four rebuilds run side by side while pages keep loading.
  await blocker.query("commit");
  blocking = false;
  let done = false;
  void settled.then(() => (done = true));
  let rounds = 0;
  const slowest = PAGES.map(() => 0);
  const phase2: TimedSave[] = [];
  const phase2Deadline = Date.now() + PAGE_PHASE_MAX_MS;
  while (!done) {
    assert.ok(Date.now() < phase2Deadline, `the four rebuilds did not finish within ${PAGE_PHASE_MAX_MS} ms`);
    const read = await readPages(PAGE_READ_TIMEOUT_MS);
    read.times.forEach((t, i) => (slowest[i] = Math.max(slowest[i], t)));
    record(phase2, read);
    rounds++;
    await sleep(20);
  }
  await settled;
  assert.equal(assertPhaseSpan(PAGE_PHASES[1], PAGES.length, phase2), rounds, "every phase-2 round was recorded");
  assert.deepEqual(failures, [], "every rebuild finished without an error");
  console.log(`ok   ${rounds} rounds of page reads during the rebuilds, slowest: ${PAGES.map(([n], i) => `${n} ${Math.round(slowest[i])} ms`).join(", ")}`);
  assertReadWaits(phase2, watcher.list(), boundOf, "while the four rebuilds ran side by side");
  const slowRounds = phase2.filter((r) => r.ms > boundOf(r)).length;
  console.log(
    `ok   page reads within their usual time during the rebuilds (${slowRounds} slow reads; at most ` +
      `${PAGES_LIMIT_TEXT})`,
  );

  assert.ok(await a.totals.ready(), "event totals ready");
  assert.ok(await a.summaries.ready(), "item summaries ready");
  assert.ok(await a.receiptHeads.ready(), "receipts ready");
  assert.ok(await a.fo.ready(), "field usage ready");
  // Field usage may still be filling its spans (reads use the day rows meanwhile); let it finish first.
  await a.fo.rebuild();
  const after = (await readPages(30_000)).results;
  assert.deepEqual(after, want, "pages show the same numbers from the rebuilt tables as from the events");
  assert.equal(inUse(), 0, "no pool connection left out after the rebuilds");
  console.log("ok   all four rebuilt; pages show the same numbers as before");
} finally {
  if (blocking) await blocker.query("rollback").catch(() => undefined);
  await watcher.stop().catch(() => undefined);
  await blocker.end().catch(() => undefined);
  await cleanup();
  await pool.end();
}
