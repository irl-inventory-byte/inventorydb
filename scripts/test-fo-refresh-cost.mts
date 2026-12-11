// The field usage refresh of a big save (refreshFo, fo-checkouts.ts: the delete of the changed check-outs, "foGone",
// and their recompute, "foCompute") must cost per changed check-out, not per item history. Both used OR conditions
// (`occurred_at >= lo or next_at is null or next_at >= lo`, `occurred_at >= lo or event_id = any(...)`) that broke
// the (item_id, occurred_at) index range and read every check-out / event of each item, so saves slowed all day as
// items aged (scripts/LOAD-TEST.md, the 1 h 50 min run). This test catches a change that brings such a read back.
//
// For two history sizes (H_SMALL and H_LARGE made-up events per item, check-out / check-in in turn, 10 minutes
// apart), each in its own transaction that is rolled back: add N items with that history, fill fo_checkouts and
// fo_use_days from it, analyze, then run saves of one new event per item, as load-test-fo-refresh.mts does (a
// check-out 15 minutes before each item's newest event, and a check-in 1 minute after it). It counts the pages
// foGone and foCompute read (buffer hits + reads, all tables and indexes, this transaction only:
// pg_stat_get_xact_blocks_fetched), so the result does not depend on machine load, and fails when the large
// history costs more than MAX_RATIO times the small one. Times are printed for information only. Run against a
// scratch database (run-db-tests.mts); skipped without DATABASE_URL.
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { createPool } from "../src/lib/store/postgres";
import { refreshFo } from "../src/lib/store/fo-checkouts";

if (!process.env.DATABASE_URL) {
  console.log("test-fo-refresh-cost: skipped (no DATABASE_URL)");
  process.exit(0);
}

const N = 40;
const H_SMALL = 60;
const H_LARGE = 600;
/**
 * Allowed growth of page reads from the small to the large (10x) history. The index-range form reads about the
 * same (deeper indexes add a page or two per lookup); the old OR form read ~10x.
 */
const MAX_RATIO = 2.5;
const STEPS = ["foGone", "foCompute"] as const;
type Step = (typeof STEPS)[number];

/** The saves: one event per item, at this offset from its newest event. */
const SAVES = [
  { name: "check-out before the newest event", action: "check_out", status: "with_fo", off: "-15 minutes" },
  { name: "check-in after the newest event", action: "check_in", status: "in_hub", off: "1 minute" },
];

const pool = createPool(process.env.DATABASE_URL);

interface Run {
  h: number;
  checkoutsPerItem: number;
  saves: Record<Step, { pages: number; ms: number }>[];
}

/** Pages read so far in this transaction, over every table and index of the schema. */
async function pagesRead(c: PoolClient): Promise<number> {
  const { rows } = await c.query<{ n: string }>(
    `select coalesce(sum(pg_stat_get_xact_blocks_fetched(c.oid)), 0)::bigint as n
     from pg_class c join pg_namespace s on s.oid = c.relnamespace
     where s.nspname = current_schema() and c.relkind in ('r', 'i', 't')`,
  );
  return Number(rows[0].n);
}

const stepOf = (sql: unknown): Step | null =>
  typeof sql !== "string" ? null : sql.includes("with gone as") ? "foGone" : sql.includes("with ins as") ? "foCompute" : null;

async function run(h: number, tag: string): Promise<Run> {
  const c = await pool.connect();
  const query = c.query.bind(c) as (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  try {
    await c.query("begin");
    const ids = Array.from({ length: N }, (_, i) => `TFC${tag}-I${String(i).padStart(3, "0")}`);
    await c.query("insert into items (item_id, item_type) select i, 'sd_card' from unnest($1::text[]) i", [ids]);
    await c.query(
      `insert into events (event_id, item_id, action, status_after, to_id, to_person, hub, occurred_at)
       select i || '-E' || k, i, case when k % 2 = 0 then 'check_out' else 'check_in' end,
         case when k % 2 = 0 then 'with_fo' else 'in_hub' end, 'TFC-F' || (k % 7), 'TFC FO ' || (k % 7), 'TFC-H',
         to_char(timestamp '2026-01-01' + (k * 10 + n % 10) * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
       from unnest($1::text[]) with ordinality x(i, n), generate_series(0, $2::int - 1) k order by k, n`,
      [ids, h],
    );
    // fo_checkouts and its day rows as the app would keep them for this history.
    await c.query(
      `insert into fo_checkouts (event_id, item_id, occurred_at, seq, to_id, to_person, hub, from_hub, next_at, next_seq)
       select event_id, item_id, occurred_at, _seq, to_id, to_person, hub, from_hub, nx_at, nx_seq from (
         select e.*, lead(occurred_at) over w as nx_at, lead(_seq) over w as nx_seq from events e where e.item_id = any($1)
         window w as (partition by item_id order by occurred_at, _seq)) x
       where action = 'check_out' and status_after = 'with_fo'`,
      [ids],
    );
    await c.query(
      `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, item_type, uses, secs, open_n, open_s)
       select substr(occurred_at, 1, 10), item_id, to_id, to_person, hub, from_hub, 'sd_card', count(*)::int,
         coalesce(sum(extract(epoch from (next_at::timestamptz - occurred_at::timestamptz))) filter (where next_at is not null), 0),
         (count(*) filter (where next_at is null))::int,
         coalesce(sum(extract(epoch from occurred_at::timestamptz)) filter (where next_at is null), 0)
       from fo_checkouts where item_id = any($1) group by 1, 2, 3, 4, 5, 6`,
      [ids],
    );
    await c.query("analyze events, items, fo_checkouts, fo_use_days, fo_use_spans");
    const checkouts = (await c.query("select count(*)::int as n from fo_checkouts where item_id = any($1)", [ids])).rows[0].n;

    const saves: Run["saves"] = [];
    for (const [s, save] of SAVES.entries()) {
      const ins = await c.query<{ item_id: string; occurred_at: string }>(
        `insert into events (event_id, item_id, action, status_after, to_id, to_person, hub, occurred_at)
         select i || '-S${s}', i, $2, $3, 'TFC-NEW', 'TFC NEW', 'TFC-H',
           to_char((select max(occurred_at) from events where item_id = i)::timestamptz at time zone 'UTC' + $4::interval,
             'YYYY-MM-DD"T"HH24:MI:SS"Z"')
         from unnest($1::text[]) i returning item_id, occurred_at`,
        [ids, save.action, save.status, save.off],
      );
      const got = {} as Run["saves"][number];
      (c as unknown as { query: unknown }).query = async (sql: string, params?: unknown[]) => {
        const step = stepOf(sql);
        if (!step) return query(sql, params);
        const before = await pagesRead(c);
        const at = performance.now();
        const out = await query(sql, params);
        const ms = Math.round(performance.now() - at);
        // Less the pagesRead query's own reads (measured by running it twice).
        const after = await pagesRead(c);
        const self = (await pagesRead(c)) - after;
        const prev = got[step];
        got[step] = { pages: (prev?.pages ?? 0) + after - before - self, ms: (prev?.ms ?? 0) + ms };
        return out;
      };
      try {
        await refreshFo(c, ins.rows);
      } finally {
        (c as unknown as { query: unknown }).query = query;
      }
      for (const step of STEPS) assert.ok(got[step], `${save.name}: refreshFo ran no ${step} statement (its SQL changed? update stepOf)`);
      saves.push(got);
    }
    return { h, checkoutsPerItem: checkouts / N, saves };
  } finally {
    await query("rollback").catch(() => {});
    c.release();
  }
}

try {
  const small = await run(H_SMALL, "s");
  const large = await run(H_LARGE, "l");
  for (const r of [small, large])
    console.log(
      `test-fo-refresh-cost: ${N} items, ~${Math.round(r.checkoutsPerItem)} check-outs per item: ` +
        r.saves.map((s, i) => `save ${i + 1} ` + STEPS.map((k) => `${k} ${s[k].pages} pages / ${s[k].ms} ms`).join(", ")).join("; "),
    );
  assert.ok(large.checkoutsPerItem >= 5 * small.checkoutsPerItem, "the large history is not much larger than the small one");
  const failures: string[] = [];
  SAVES.forEach((save, i) => {
    for (const step of STEPS) {
      const s = small.saves[i][step];
      const l = large.saves[i][step];
      assert.ok(s.pages > 0, `${save.name}: ${step}: no pages counted (statistics off?)`);
      const ratio = l.pages / s.pages;
      console.log(
        `test-fo-refresh-cost: ${save.name}: ${step}: ${ratio.toFixed(2)}x the pages with ` +
          `${(large.checkoutsPerItem / small.checkoutsPerItem).toFixed(1)}x the history`,
      );
      if (ratio > MAX_RATIO)
        failures.push(
          `${save.name}: ${step} read ${l.pages} pages with ~${Math.round(large.checkoutsPerItem)} check-outs per item but ` +
            `${s.pages} with ~${Math.round(small.checkoutsPerItem)} (${ratio.toFixed(2)}x, at most ${MAX_RATIO}x allowed)`,
        );
    }
  });
  assert.ok(
    !failures.length,
    `the field usage refresh of a save grows with item history again (an OR condition reading each item's whole history?):\n  ${failures.join("\n  ")}`,
  );
  console.log("ok   field usage refresh of a big save does not grow with item history");
} finally {
  await pool.end();
}
