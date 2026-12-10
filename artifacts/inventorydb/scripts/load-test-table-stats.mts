// Load-test helper (see scripts/LOAD-TEST.md, step 7): while save loops run against DATABASE_URL (a scratch database,
// never the real one), samples every EVERY seconds (default 60) the tables saves rewrite and logs one JSON line per
// sample to the file given as the first argument, until the file given as the second argument exists:
// - per table: live / dead rows, updates (and how many were HOT, i.e. needed no index entry), heap and index size,
//   how often autovacuum / autoanalyze ran on it;
// - today's (IST) field usage rows: day rows and check-out rows, and the check-out events the save loops added (LTS-);
// - two probes over a fixed pick of PROBE (default 300) items, timed with their page reads (buffers): the zero-use day
//   rows lookup a field usage refresh deletes with (grows with dead day rows), and the items' FO check-out events
//   (grows with each item's history), to tell table bloat apart from longer histories.
import { appendFileSync, existsSync } from "node:fs";
import pg from "pg";
import { readEnvNumber } from "../src/lib/env-number";

const [out, stopFile] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!out || !stopFile || !/\/lt[^/?]*(\?.*)?$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m tsx scripts/load-test-table-stats.mts <out.jsonl> <stop-file>");
  process.exit(1);
}
let every: number;
let probeSize: number;
try {
  every = readEnvNumber("EVERY", process.env.EVERY, 60, { min: 1, what: "number of seconds" });
  probeSize = readEnvNumber("PROBE", process.env.PROBE, 300, { min: 1, whole: true, what: "number of items" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const TABLES = [
  "fo_checkouts", "fo_use_days", "fo_use_spans", "item_latest", "item_person_latest", "rig_board", "rig_board_state",
  "receipt_heads", "receipt_groups", "receipt_search", "event_totals", "event_totals_hubs", "event_totals_all",
  "event_totals_hubs_all", "event_totals_days_to", "event_totals_days_from", "items", "events",
];
const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("connection error:", err.message));
await client.connect();
const probeItems = (await client.query<{ item_id: string }>("select item_id from items order by md5(item_id) limit $1", [probeSize])).rows.map(
  (r) => r.item_id,
);
const IST = 5.5 * 3600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Time and page reads (shared buffers hit + read) of one query, from explain analyze. */
async function probe(sql: string, params: unknown[]) {
  const res = await client.query(`explain (analyze, buffers, format json) ${sql}`, params);
  const plan = (res.rows[0]["QUERY PLAN"] as { Plan: Record<string, number>; "Execution Time": number }[])[0];
  return {
    ms: Math.round(plan["Execution Time"] * 10) / 10,
    hit: plan.Plan["Shared Hit Blocks"],
    read: plan.Plan["Shared Read Blocks"],
  };
}

while (!existsSync(stopFile)) {
  const started = Date.now();
  try {
    const today = new Date(Date.now() + IST).toISOString().slice(0, 10);
    const stats = await client.query(
      `select s.relname, s.n_live_tup as live, s.n_dead_tup as dead, s.n_tup_upd as upd, s.n_tup_hot_upd as hot,
         pg_relation_size(s.relid) as heap, pg_indexes_size(s.relid) as idx, s.autovacuum_count as av,
         s.autoanalyze_count as aa, s.last_autovacuum as last_av
       from pg_stat_user_tables s where s.relname = any($1)`,
      [TABLES],
    );
    const tables = Object.fromEntries(
      stats.rows.map((r) => [
        r.relname,
        { live: +r.live, dead: +r.dead, upd: +r.upd, hot: +r.hot, heapMB: +(r.heap / 2 ** 20).toFixed(1), idxMB: +(r.idx / 2 ** 20).toFixed(1), av: +r.av, aa: +r.aa, lastAv: r.last_av },
      ]),
    );
    const counts = (
      await client.query(
        `select (select count(*) from fo_use_days where day = $1)::int as days_today,
           (select count(*) from fo_checkouts where occurred_at >= $1)::int as checkouts_today,
           (select count(*) from events where event_id >= 'LTS-' and event_id < 'LTS.')::int as lts_events`,
        [today],
      )
    ).rows[0];
    const zeroDays = await probe("select count(*) from fo_use_days where item_id = any($1) and uses = 0", [probeItems]);
    const history = await probe(
      "select count(*) from events where item_id = any($1) and action = 'check_out' and status_after = 'with_fo'",
      [probeItems],
    );
    appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), ...counts, zeroDays, history, tables })}\n`);
  } catch (err) {
    console.error(new Date().toISOString(), "sample failed:", err instanceof Error ? err.message : err);
  }
  await sleep(Math.max(0, every * 1000 - (Date.now() - started)));
}
await client.end();
