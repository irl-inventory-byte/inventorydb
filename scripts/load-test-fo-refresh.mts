// Load-test helper (see scripts/LOAD-TEST.md): page reads of the field usage refresh a big save runs (refreshFo's
// delete of the changed check-outs, `foGone`, and their recompute, `foCompute`), for N (default 300) items with H
// (default 1201) made-up events each (check-out / check-in in turn, 10 minutes apart), to show they follow the save,
// not each item's history. Builds its own scratch database on DATABASE_URL's server (dropped at the end), fills
// fo_checkouts from the events, then saves one event per item (ACT, default check_out) OFF (default -15 minutes, so
// before each item's newest event; '1 minute' = after it) from its newest event, in a rolled-back transaction, with
// each statement run once under `explain (analyze, buffers)` first. Try H=201 / 1201 / 3001: the numbers should not
// change.
import pg from "pg";
import { readFileSync } from "node:fs";
import { refreshFo } from "../src/lib/store/fo-checkouts";
import { readEnvNumber } from "../src/lib/env-number";

const dev = process.env.DATABASE_URL;
if (!dev) throw new Error("DATABASE_URL is not set");
const N = readEnvNumber("N", process.env.N, 300);
const H = readEnvNumber("H", process.env.H, 1201);
const ACT = process.env.ACT ?? "check_out";
const OFF = process.env.OFF ?? "-15 minutes";
if (!/^[a-z_]+$/.test(ACT) || !/^[-\w ]+$/.test(OFF)) throw new Error("ACT / OFF: letters, digits, spaces only");

const name = `inventorydb_test_fo_refresh_${Date.now()}`;
const url = new URL(dev);
url.pathname = `/${name}`;
const admin = new pg.Client({ connectionString: dev });
await admin.connect();
await admin.query(`create database ${name}`);
const c = new pg.Client({ connectionString: url.toString() });
try {
  await c.connect();
  await c.query(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  await c.query(`insert into items (item_id, item_type) select 'I'||i, 'sd_card' from generate_series(1, ${N}) i`);
  await c.query(`insert into events (event_id, item_id, action, status_after, to_id, to_person, hub, occurred_at)
    select 'E'||i||'-'||k, 'I'||i, case when k % 2 = 0 then 'check_out' else 'check_in' end,
      case when k % 2 = 0 then 'with_fo' else 'in_hub' end, 'F'||(k % 7), 'FO '||(k % 7), 'H1',
      to_char(timestamp '2026-01-01' + (k * 10 + i % 10) * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    from generate_series(1, ${N}) i, generate_series(0, ${H} - 1) k order by k, i`);
  await c.query(`insert into fo_checkouts select event_id, item_id, occurred_at, _seq, to_id, to_person, hub, from_hub, nx_at, nx_seq from (
      select e.*, lead(occurred_at) over w as nx_at, lead(_seq) over w as nx_seq from events e
      window w as (partition by item_id order by occurred_at, _seq)) x
    where action = 'check_out' and status_after = 'with_fo'`);
  await c.query("analyze");

  const out: Record<string, unknown> = { items: N, eventsPerItem: H };
  const query = c.query.bind(c);
  (c as unknown as { query: unknown }).query = async (sql: unknown, params?: unknown[]) => {
    const kind = typeof sql !== "string" ? null : sql.includes("with gone as") ? "foGone" : sql.includes("with ins as") ? "foCompute" : null;
    if (kind) {
      await query("savepoint x");
      const r = await query(`explain (analyze, buffers, format json) ${sql}`, params);
      await query("rollback to savepoint x");
      const p = r.rows[0]["QUERY PLAN"][0];
      out[kind] = { pages: p.Plan["Shared Hit Blocks"] + p.Plan["Shared Read Blocks"], ms: Math.round(p["Execution Time"]) };
    }
    return query(sql as string, params);
  };
  await c.query("begin");
  const ins = await c.query<{ item_id: string; occurred_at: string }>(
    `insert into events (event_id, item_id, action, status_after, occurred_at)
     select 'N'||i, 'I'||i, '${ACT}', '${ACT === "check_out" ? "with_fo" : "in_hub"}',
       to_char((select max(occurred_at) from events where item_id = 'I'||i)::timestamptz at time zone 'UTC' + interval '${OFF}', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
     from generate_series(1, ${N}) i returning item_id, occurred_at`,
  );
  await refreshFo(c as unknown as pg.PoolClient, ins.rows);
  await c.query("rollback");
  console.log(JSON.stringify(out));
} finally {
  await c.end().catch(() => undefined);
  await admin.query(`drop database if exists ${name}`);
  await admin.end();
}
