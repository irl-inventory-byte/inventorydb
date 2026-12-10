// Each kept table's rebuild against a slow save, against a real Postgres (DATABASE_URL); skipped without one.
// Event totals, receipts and field usage hold saves for their rebuild steps through holdingSaves()
// (src/lib/store/hold-saves.ts): it waits for the saves already writing without requesting a lock, then locks
// with bounded tries, so saves that start meanwhile never queue behind a slow save. A step that locked events and
// items itself would queue every new save behind its lock request until the slow save finishes
// (check-save-holds.mts catches the plain "lock table" in code; this catches it however the step gets there).
//
// For each of the three: a stand-in "slow save" keeps events and items locked for writing for HOLD_SLOW_SAVE.slowMs; the
// rebuild is started and, once its first held step is waiting for the slow save (polling pg_locks, or queued on a
// lock of events/items), a real handover is saved. It must go through quickly (well before the slow save ends),
// and the rebuild must still finish (after the slow save) with its table ready.
// Test rows use ids starting with HS- and are removed at the end.
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { EventTotals } from "../src/lib/store/event-totals";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";
import { HOLD_SLOW_SAVE } from "./save-waits";

if (!process.env.DATABASE_URL) {
  console.log("test-hold-slow-save: skipped (no DATABASE_URL)");
  process.exit(0);
}
// Timings (how long the slow save lasts, by when the rebuild must be waiting for it, the bound the save made
// meanwhile must stay under): HOLD_SLOW_SAVE in save-waits.ts, used directly so test-save-waits.mts can check them.
const ITEMS = 200;

const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool);
const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanup() {
  await pool.query("delete from events where event_id like 'HS-%'");
  await pool.query("delete from items where item_id like 'HS-%'");
}

async function seed() {
  await pool.query(
    `insert into items (item_id, item_type, status, current_hub)
     select 'HS-I' || k, (array['sd_card', 'rig', 'mobile', 'power_bank'])[k / 2 % 4 + 1], 'in_stock', 'HS-HUB'
     from generate_series(1, ${ITEMS}) k`,
  );
  // Check-outs and returns over 6 days (several event totals pieces), written behind the app's back.
  await pool.query(
    `insert into events (event_id, batch_id, item_id, action, from_person, to_person, hub, status_after,
       occurred_at, recorded_at, recorded_by, note, from_id, to_id, from_hub)
     select 'HS-E' || bt || '-' || j, 'HS-B' || lpad(bt::text, 5, '0'), 'HS-I' || ((bt * 2 + j) % ${ITEMS} + 1),
       case when bt % 2 = 0 then 'check_out' else 'receive' end, 'Hub', 'Asha HS', 'HS-HUB',
       case when bt % 2 = 0 then 'with_fo' else 'in_stock' end, t, t, 'hs@example.com', '',
       case when bt % 2 = 0 then '' else 'HS-P' || bt % 5 end, 'HS-P' || bt % 5, 'HS-HUB0'
     from generate_series(1, 600) bt cross join generate_series(1, 2) j
     cross join lateral (select to_char((timestamptz '2026-11-01T00:00:00+05:30' + bt * interval '900 seconds')
       at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' as t) x
     order by bt, j`,
  );
  await pool.query("analyze events, items");
}

/** A new check-out of one test item (events, then the item: the same two transactions as a handover). */
async function save(k: number) {
  const id = `HS-I${(k % ITEMS) + 1}`;
  const at = nowIst();
  const ev: Row = {
    event_id: `HS-N${k}-${Date.now()}`, batch_id: `HS-N${k}-${Date.now()}`, item_id: id, action: "check_out",
    from_person: "Hub", to_person: "Asha HS", hub: "HS-HUB", status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "hs@example.com", note: "", from_id: "", to_id: "HS-P1", from_hub: "HS-HUB0",
  };
  await a.append("events", [ev]);
  await a.upsert("items", [{ item_id: id, status: "with_fo", current_holder: "HS-P1", last_event_id: ev.event_id, updated_at: at }]);
}

/**
 * Whether another connection of this database is waiting for the slow save on behalf of a hold: running the
 * in-flight poll of holdingSaves (since `since`), or queued on a lock of events / items.
 */
async function holdWaiting(own: number[], since: string): Promise<"polling" | "queued" | null> {
  const { rows } = await pool.query<{ kind: "polling" | "queued" }>(
    `select 'queued' as kind from pg_locks l
     where not l.granted and l.locktype = 'relation' and l.relation in ('events'::regclass, 'items'::regclass)
       and l.database = (select oid from pg_database where datname = current_database()) and not (l.pid = any($1))
     union all
     select 'polling' from pg_stat_activity s
     where s.datname = current_database() and not (s.pid = any($1)) and s.state_change >= $2::timestamptz
       and s.query like 'select pid, virtualtransaction as vx from pg_locks%'`,
    [own, since],
  );
  if (rows.some((r) => r.kind === "queued")) return "queued";
  return rows.length ? "polling" : null;
}

const REBUILDS: { name: string; run: () => Promise<void>; ready: () => Promise<boolean> }[] = [
  { name: "event totals", run: () => a.totals.rebuild({ force: true }), ready: () => a.totals.ready() },
  { name: "receipts", run: () => a.receiptHeads.rebuild({ force: true }), ready: () => a.receiptHeads.ready() },
  { name: "field usage", run: () => a.fo.rebuild({ force: true }), ready: () => a.fo.ready() },
];

async function scenario(r: (typeof REBUILDS)[number], k: number) {
  const slowSave: PoolClient = await pool.connect();
  let release: Promise<void> | null = null;
  let rebuild: Promise<void> | null = null;
  try {
    const own = [(await slowSave.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid];
    const since = (await pool.query<{ t: string }>("select now()::text as t")).rows[0].t;
    await slowSave.query("begin");
    await slowSave.query("lock table events, items in row exclusive mode");
    const slowStart = performance.now();
    // The slow save ends on its own timer, so a save stuck behind a lock request fails the check, not hangs.
    let releasedAt = 0;
    release = (async () => {
      await sleep(Math.max(0, slowStart + HOLD_SLOW_SAVE.slowMs - performance.now()));
      releasedAt = performance.now();
      await slowSave.query("commit");
    })();
    let doneAt = 0;
    rebuild = r.run().then(() => void (doneAt = performance.now()));
    let waiting: "polling" | "queued" | null = null;
    while (!waiting && performance.now() < slowStart + HOLD_SLOW_SAVE.reachByMs) {
      waiting = await holdWaiting(own, since);
      if (!waiting) await sleep(10);
    }
    assert.ok(waiting, `${r.name}: the rebuild did not reach a step holding saves within ${HOLD_SLOW_SAVE.reachByMs} ms`);
    const t = performance.now();
    await save(k);
    const savedMs = performance.now() - t;
    await release;
    await rebuild;
    assert.ok(
      savedMs < HOLD_SLOW_SAVE.saveBoundMs,
      `${r.name}: a save waited ${Math.round(savedMs)} ms behind a rebuild step (slow save in flight: ${HOLD_SLOW_SAVE.slowMs} ms; the step ${waiting === "queued" ? "requested a lock of events/items instead of waiting through hold-saves.ts" : "was waiting through hold-saves.ts"})`,
    );
    assert.equal(waiting, "polling", `${r.name}: a rebuild step queued a lock request on events/items behind the slow save`);
    assert.ok(doneAt >= releasedAt, `${r.name}: the rebuild finished after the slow save`);
    assert.ok(await r.ready(), `${r.name}: ready after the rebuild`);
    console.log(`ok   ${r.name}: a save during the rebuild's held step went through in ${Math.round(savedMs)} ms (slow save in flight: ${HOLD_SLOW_SAVE.slowMs} ms)`);
  } finally {
    await release?.catch(() => undefined);
    await rebuild?.catch(() => undefined);
    await slowSave.query("rollback").catch(() => undefined);
    slowSave.release();
  }
}

try {
  await cleanup();
  await seed();
  for (const [i, r] of REBUILDS.entries()) {
    await EventTotals.markStale(pool);
    await ReceiptHeads.markStale(pool);
    await FoCheckouts.markStale(pool);
    await scenario(r, i);
  }
} finally {
  await cleanup().catch(() => undefined);
  await pool.end();
}
