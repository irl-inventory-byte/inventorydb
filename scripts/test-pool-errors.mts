// A database connection dropped under the app (a database restart, failover, idle-in-transaction timeout) must
// fail only the job using it, never the whole server. Against a real Postgres (DATABASE_URL); skipped without one.
// node-postgres emits 'error' on a client whose connection goes away; with no listener that is an uncaught
// exception that ends the process. pg-pool listens only while a client is idle, so createPool gives every client
// a listener of its own. Using the app's real pool (createPool), this ends with pg_terminate_backend:
//  1. a checked-out connection idle in a transaction (as a rebuild or repair between pieces): the process keeps
//     running, the error is logged, the job's next query rejects, the pool discards the connection on release,
//     and later queries succeed;
//  2. a checked-out connection in the middle of a statement: that statement rejects, the rest as above;
//  3. an idle connection in the pool: the pool drops it and later queries succeed.
// No uncaughtException handler is installed on purpose: a missing listener crashes this script (test failure).
import assert from "node:assert/strict";
import pg, { type PoolClient } from "pg";
import { createPool } from "../src/lib/store/postgres";

if (!process.env.DATABASE_URL) {
  console.log("test-pool-errors: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
// The test's own connection for ending backends and watching pg_stat_activity, outside the pool under test.
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

const logged: string[] = [];
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  logged.push(args.map(String).join(" "));
};

async function pidOf(client: PoolClient): Promise<number> {
  const { rows } = await client.query("select pg_backend_pid() as pid");
  return rows[0].pid as number;
}

/** Ends the backend from the test's own connection and waits until it is gone. */
async function terminate(pid: number) {
  const { rows } = await admin.query("select pg_terminate_backend($1) as ok", [pid]);
  assert.equal(rows[0].ok, true, `backend ${pid} was terminated`);
  for (let i = 0; i < 100; i++) {
    const { rowCount } = await admin.query("select 1 from pg_stat_activity where pid = $1", [pid]);
    if (!rowCount) return;
    await sleep(50);
  }
  assert.fail(`backend ${pid} still there after pg_terminate_backend`);
}

/** The client's 'error' event has come (pg marks it not queryable), within a few seconds. */
async function waitDropped(client: PoolClient) {
  for (let i = 0; i < 100; i++) {
    if (!(client as unknown as { _queryable: boolean })._queryable) return;
    await sleep(50);
  }
  assert.fail("client never noticed its connection was ended");
}

async function stillWorks(label: string) {
  // Several at once, so new connections are opened as well as idle ones reused.
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => pool.query("select $1::int as n", [i])));
  assert.deepEqual(results.map((r) => r.rows[0].n), [0, 1, 2, 3, 4, 5, 6, 7], `${label}: later queries succeed`);
}

try {
  // 1. Idle in a transaction, checked out.
  {
    logged.length = 0;
    const client = await pool.connect();
    const pid = await pidOf(client);
    await client.query("begin");
    await client.query("select count(*) from pg_class");
    await terminate(pid);
    await waitDropped(client);
    await sleep(200); // any uncaught 'error' would have ended the process by now
    assert.ok(logged.some((l) => l.includes("[postgres] connection error")), "idle-in-transaction: the error was logged");
    await assert.rejects(client.query("select 1"), "idle-in-transaction: the job's next query fails");
    client.release();
    const { rowCount } = await admin.query("select 1 from pg_stat_activity where pid = $1", [pid]);
    assert.equal(rowCount, 0);
    await stillWorks("idle-in-transaction");
    console.log("test-pool-errors: connection ended while idle in a transaction — process kept running");
  }

  // 2. In the middle of a statement, checked out (also in a transaction).
  {
    logged.length = 0;
    const client = await pool.connect();
    const pid = await pidOf(client);
    await client.query("begin");
    const running = client.query("select pg_sleep(30)");
    const failed = assert.rejects(running, "mid-statement: the running statement fails");
    for (let i = 0; i < 100; i++) {
      const { rows } = await admin.query("select state from pg_stat_activity where pid = $1", [pid]);
      if (rows[0]?.state === "active") break;
      await sleep(20);
    }
    await terminate(pid);
    await failed;
    await waitDropped(client);
    await sleep(200);
    await assert.rejects(client.query("select 1"), "mid-statement: the job's next query fails");
    client.release(new Error("connection lost"));
    await stillWorks("mid-statement");
    console.log("test-pool-errors: connection ended mid-statement — the statement failed, process kept running");
  }

  // 3. Idle in the pool.
  {
    logged.length = 0;
    const client = await pool.connect();
    const pid = await pidOf(client);
    client.release();
    const before = pool.totalCount;
    await terminate(pid);
    for (let i = 0; i < 100 && pool.totalCount >= before; i++) await sleep(50);
    assert.ok(pool.totalCount < before, "idle: the pool dropped the ended connection");
    await stillWorks("idle");
    console.log("test-pool-errors: idle connection ended — the pool dropped it");
  }

  console.error = consoleError;
  console.log("test-pool-errors: ok");
} finally {
  console.error = consoleError;
  await pool.end();
  await admin.end();
}
