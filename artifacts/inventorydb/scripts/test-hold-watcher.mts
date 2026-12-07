// Checks the HoldWatcher in save-waits.ts against a real Postgres (DATABASE_URL); skipped without one.
// The rebuild save-time tests (test-rebuild-saves, -fail, -final-fail, -kill, test-totals-kill) print every slow
// moment with the rebuild holds the watcher saw. If its pg_locks query stopped matching (a lock mode, the
// advisory key layout, or a REBUILD_LOCKS key change), every slow moment would read "overlapping holds: none seen"
// and nothing would fail. So here each rebuild's hold is made the way the app makes it (its advisory key taken
// with pg_advisory_lock on its own connection, then a transaction from holdingSaves: `lock table events, items in
// share mode`) and the watcher must report it with the right rebuild name and a duration close to the real one.
// Also: a hold without a rebuild key is reported with no name; a key held without the SHARE lock, or a save's own
// lock on events, is not a hold; two holds in a row on one connection are two holds. And a rebuild that holds
// saves some other way than holdingSaves (a lock on items only, or a stronger mode than SHARE on events) is still
// reported, naming the locks it held, while locks that don't block saves (a read's, SELECT FOR UPDATE's) are not.
// The key may also be taken per transaction (pg_advisory_xact_lock inside the hold), and a key above 2^32 or a
// negative one spreads over pg_locks' classid and objid: the watcher must name those holds too, not report them
// as "(no rebuild key)".
import assert from "node:assert/strict";
import pg from "pg";
import { READ_LOCK } from "../src/lib/store/fo-checkouts";
import { holdingSaves } from "../src/lib/store/hold-saves";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import { HoldWatcher, describeHold, type Hold } from "./save-waits";

// Without a database too: every rebuild key is a whole number JavaScript passes to Postgres exactly (a safe
// integer, so within bigint), and the keys differ from each other and from READ_LOCK.
{
  const keys = Object.values(REBUILD_LOCKS);
  for (const [name, key] of Object.entries(REBUILD_LOCKS)) {
    assert.ok(Number.isSafeInteger(key), `REBUILD_LOCKS.${name} (${key}) must be a safe integer`);
  }
  assert.equal(new Set([...keys, READ_LOCK]).size, keys.length + 1, "REBUILD_LOCKS keys and READ_LOCK must all differ");
}

if (!process.env.DATABASE_URL) {
  console.log("test-hold-watcher: skipped (no DATABASE_URL)");
  process.exit(0);
}
const url = process.env.DATABASE_URL;
const HOLD_MS = 400;
/** The watcher polls every ~25 ms and starts a hold from the server's xact_start; allow for polling and timer slack. */
const TOLERANCE_MS = 150;

const pool = new pg.Pool({ connectionString: url, max: 3 });
const watcher = new HoldWatcher(url);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const holdMs = (h: Hold) => h.to - h.from;

/**
 * Holds saves for ~HOLD_MS (sleeping in the server) as the app does, under `key` if given; returns the real span.
 * With `lockSql`, the transaction takes that lock instead of going through holdingSaves.
 * `xact`: take the key inside the hold's transaction (pg_advisory_xact_lock) instead of on the session.
 */
async function hold(
  key: number | bigint | null,
  client?: pg.PoolClient,
  lockSql?: string,
  xact = false,
): Promise<{ from: number; to: number; pid: number }> {
  const c = client ?? (await pool.connect());
  const k = key === null ? null : String(key);
  try {
    if (k !== null && !xact) await c.query("select pg_advisory_lock($1::bigint)", [k]);
    const pid = (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    const from = performance.now();
    const sleepSql = `select pg_sleep(${HOLD_MS / 1000})`;
    const xactKey = async (x: pg.PoolClient) => {
      if (k !== null && xact) await x.query("select pg_advisory_xact_lock($1::bigint)", [k]);
    };
    if (lockSql) {
      await c.query("begin");
      try {
        await c.query(lockSql);
        await xactKey(c);
        await c.query(sleepSql);
      } finally {
        await c.query("commit");
      }
    } else
      await holdingSaves(c, async (x) => {
        await xactKey(x);
        await x.query(sleepSql);
      });
    const to = performance.now();
    if (k !== null && !xact) await c.query("select pg_advisory_unlock($1::bigint)", [k]);
    return { from, to, pid };
  } finally {
    if (!client) c.release();
  }
}

/** Waits for the watcher's next couple of samples, then returns what it saw since the last reset. */
async function seen(): Promise<Hold[]> {
  await sleep(100);
  const holds = watcher.list();
  watcher.reset();
  return holds;
}

function assertMatches(h: Hold, real: { from: number; to: number; pid: number }, rebuild: string) {
  const what = describeHold(h);
  assert.equal(h.holdsSaves, true, `holds saves: ${what}`);
  assert.equal(h.rebuild, rebuild, `rebuild name: ${what}`);
  assert.equal(h.pid, real.pid, `pid: ${what}`);
  const realMs = real.to - real.from;
  assert.ok(Math.abs(holdMs(h) - realMs) <= TOLERANCE_MS, `held ${Math.round(holdMs(h))} ms, really ${Math.round(realMs)} ms: ${what}`);
  assert.ok(Math.abs(h.from - real.from) <= TOLERANCE_MS, `start off by ${Math.round(h.from - real.from)} ms: ${what}`);
  // The piece sat in pg_sleep the whole time, so the sampled waits must say so.
  assert.ok((h.waits.get("Timeout:PgSleep") ?? 0) >= 3, `expected PgSleep samples: ${what}`);
}

try {
  await watcher.start();
  await sleep(100);
  assert.deepEqual(await seen(), [], "nothing holds saves before the test starts");

  // Every rebuild's key, named by its REBUILD_LOCKS name.
  for (const [name, key] of Object.entries(REBUILD_LOCKS)) {
    const real = await hold(key);
    const holds = await seen();
    assert.equal(holds.length, 1, `${name}: expected one hold, saw ${holds.map(describeHold).join("; ") || "none"}`);
    assertMatches(holds[0], real, name);
    assert.deepEqual([...holds[0].locks].sort(), ["events ShareLock", "items ShareLock"], `${name}: locks seen`);
    assert.doesNotMatch(describeHold(holds[0]), / via /, "holdingSaves' usual locks are not spelled out");
    console.log(`  ok: ${name} hold seen (${describeHold(holds[0])}; really ${Math.round(real.to - real.from)} ms)`);
  }

  // The same keys taken per transaction (pg_advisory_xact_lock) are named the same way.
  for (const [name, key] of Object.entries(REBUILD_LOCKS)) {
    const real = await hold(key, undefined, undefined, true);
    const holds = await seen();
    assert.equal(holds.length, 1, `${name} (xact): expected one hold, saw ${holds.map(describeHold).join("; ") || "none"}`);
    assertMatches(holds[0], real, name);
  }
  console.log("  ok: every rebuild's hold seen with its key taken per transaction");

  // Keys above 2^32 and negative keys (spread over classid and objid), session- and transaction-level.
  {
    const b = BigInt;
    const wide = { above2to32: b(2) ** b(32) + b(815_204_771), nearMax: b(2) ** b(63) - b(5), negative: b(-815_204_771), nearMin: -(b(2) ** b(63)) };
    const w = new HoldWatcher(url, { keys: wide });
    await w.start();
    try {
      for (const [name, key] of Object.entries(wide)) {
        for (const xact of [false, true]) {
          const real = await hold(key, undefined, undefined, xact);
          await sleep(100);
          const holds = w.list();
          w.reset();
          assert.equal(holds.length, 1, `${name} (${xact ? "xact" : "session"}): saw ${holds.map(describeHold).join("; ") || "none"}`);
          assertMatches(holds[0], real, name);
        }
      }
      console.log("  ok: keys above 2^32 and negative keys named, session- and transaction-level");
    } finally {
      await w.stop();
    }
    watcher.reset();
  }

  // A hold with no rebuild key is still a hold, named "".
  {
    const real = await hold(null);
    const holds = await seen();
    assert.equal(holds.length, 1);
    assertMatches(holds[0], real, "");
    assert.match(describeHold(holds[0]), /^\(no rebuild key\) held saves/);
  }

  // Two holds in a row on one connection (two pieces of one rebuild) are two separate holds.
  {
    const c = await pool.connect();
    try {
      await c.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.receipts]);
      const first = await hold(null, c);
      const second = await hold(null, c);
      await c.query("select pg_advisory_unlock($1)", [REBUILD_LOCKS.receipts]);
      const holds = (await seen()).sort((x, y) => x.from - y.from);
      assert.equal(holds.length, 2, `two pieces: ${holds.map(describeHold).join("; ")}`);
      assertMatches(holds[0], first, "receipts");
      assertMatches(holds[1], second, "receipts");
    } finally {
      c.release();
    }
  }

  // Not holds: a rebuild key held between pieces (no SHARE lock), and a save's own lock on events.
  {
    const c = await pool.connect();
    const s = await pool.connect();
    try {
      await c.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.foCheckouts]);
      await s.query("begin");
      await s.query("lock table events in row exclusive mode");
      await sleep(300);
      await s.query("rollback");
      await c.query("select pg_advisory_unlock($1)", [REBUILD_LOCKS.foCheckouts]);
      assert.deepEqual((await seen()).map(describeHold), [], "a key without the SHARE lock, or a save's lock, is not a hold");
    } finally {
      c.release();
      s.release();
    }
  }
  // Holding saves another way than holdingSaves is still a hold, and says which locks it held.
  for (const [lockSql, locks] of [
    ["lock table items in share mode", ["items ShareLock"]],
    ["lock table items in exclusive mode", ["items ExclusiveLock"]],
    ["lock table events in exclusive mode", ["events ExclusiveLock"]],
    ["lock table events in share row exclusive mode", ["events ShareRowExclusiveLock"]],
    ["lock table events, items in access exclusive mode", ["events AccessExclusiveLock", "items AccessExclusiveLock"]],
  ] as const) {
    const real = await hold(REBUILD_LOCKS.receipts, undefined, lockSql);
    const holds = await seen();
    assert.equal(holds.length, 1, `${lockSql}: expected one hold, saw ${holds.map(describeHold).join("; ") || "none"}`);
    assertMatches(holds[0], real, "receipts");
    assert.deepEqual([...holds[0].locks].sort(), locks, `${lockSql}: locks seen`);
    assert.match(describeHold(holds[0]), new RegExp(`^receipts held saves via ${locks.join(" \\+ ")} \\d+ ms`));
    console.log(`  ok: ${lockSql} seen as a hold (${describeHold(holds[0])})`);
  }

  // Locks on events / items that don't block saves are not holds, even under a rebuild key.
  {
    const c = await pool.connect();
    try {
      await c.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.receipts]);
      for (const lockSql of [
        "lock table events, items in access share mode",
        "lock table events, items in row share mode",
        "lock table events, items in share update exclusive mode",
      ]) {
        await c.query("begin");
        await c.query(lockSql);
        await sleep(150);
        await c.query("commit");
      }
      await c.query("select pg_advisory_unlock($1)", [REBUILD_LOCKS.receipts]);
      assert.deepEqual((await seen()).map(describeHold), [], "locks that let saves through are not holds");
    } finally {
      c.release();
    }
  }

  // With rebuildWork, a rebuild's transaction that does not hold saves is recorded too, marked as not holding.
  {
    const work = new HoldWatcher(url, { rebuildWork: true });
    await work.start();
    const c = await pool.connect();
    try {
      await c.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.itemSummaries]);
      await c.query("begin");
      await c.query("select pg_sleep(0.3)");
      await c.query("commit");
      await c.query("select pg_advisory_unlock($1)", [REBUILD_LOCKS.itemSummaries]);
      await sleep(100);
      const holds = work.list();
      assert.equal(holds.length, 1, `rebuild work: ${holds.map(describeHold).join("; ") || "none"}`);
      assert.equal(holds[0].rebuild, "itemSummaries");
      assert.equal(holds[0].holdsSaves, false);
      assert.match(describeHold(holds[0]), /^itemSummaries worked \(not holding saves\)/);
    } finally {
      c.release();
      await work.stop();
    }
    watcher.reset();
  }
  console.log("test-hold-watcher: all passed");
} finally {
  await watcher.stop();
  await pool.end();
}
