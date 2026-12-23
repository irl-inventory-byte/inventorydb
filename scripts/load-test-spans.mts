// Load-test helper (see scripts/LOAD-TEST.md, step 7): times the field usage spans upkeep (refreshSpans: prev_d then
// the spans of each item) that a save of N (default 300) random items runs for today, against DATABASE_URL (a scratch
// database, never the real one), inside a transaction that is rolled back. PAST=k first adds k made-up day rows per
// item for every day from the start of the current 128-day span block to yesterday (rolled back too), to see what the
// same save costs once an item's block holds a real 5 lakh/day history. Each save adds today's day rows of two FOs
// per item (one that used it every day before, one new), as a check-out would, and passes refreshSpans those day
// row changes. Prints one JSON line with the day rows per item in the block and each statement's ms (two saves, the
// second warm).
//
// KEEP=1 instead keeps the made-up rows (committed): PAST rows per item per day of the block for N items (N=0: every
// item), typed as each item is, then rewrites those items' prev_d and spans afresh from all their day rows (pieces of
// 50 items, each in its own transaction under the items' locks), so the spans stay exact and the daily spans check
// (FoCheckouts.checkSpans, timed by load-test-spans-check.mts) has a real 5 lakh/day block of history to compare.
import { createPool } from "../src/lib/store/postgres";
import { dayNum, dayText, refreshSpans, MAX_LVL } from "../src/lib/store/fo-spans";
import { lockItems } from "../src/lib/store/fo-checkouts";
import { typeSql } from "../src/lib/store/event-totals";
import { readEnvNumber } from "../src/lib/env-number";

const url = process.env.DATABASE_URL ?? "";
if (!/\/lt[^/]*$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m [N=300] [PAST=0] [KEEP=1] tsx scripts/load-test-spans.mts");
  process.exit(1);
}
let n: number;
let past: number;
try {
  n = readEnvNumber("N", process.env.N, 300, { min: process.env.KEEP === "1" ? 0 : 1, whole: true, what: "number of items" });
  past = readEnvNumber("PAST", process.env.PAST, 0, { min: 0, whole: true, what: "number of rows" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const pool = createPool(url);
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const blockStart = dayText(Math.floor(dayNum(today) / 2 ** MAX_LVL) * 2 ** MAX_LVL);
const ids = (
  await pool.query<{ item_id: string }>("select item_id from items order by random() limit $1", [n || null])
).rows.map((r) => r.item_id);
if (process.env.KEEP === "1") {
  const at = performance.now();
  const ins = await pool.query(
    `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
     select to_char(d, 'YYYY-MM-DD'), i.item_id, 'LTP-' || k, 'LTP ' || k, 'h', 'h', 1, 3600, ${typeSql("i")}
     from items i, generate_series($2::date, $3::date - 1, interval '1 day') d, generate_series(1, $4::int) k
     where i.item_id = any($1::text[])
     on conflict (day, item_id, to_id, to_person, hub, from_hub) do nothing`,
    [ids, blockStart, today, past],
  );
  const insMs = performance.now() - at;
  await pool.query("analyze fo_use_days");
  const c = await pool.connect();
  try {
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      await c.query("begin");
      await lockItems(c, part);
      await refreshSpans(c, part.map((item_id) => ({ item_id, day: "" })));
      await c.query("commit");
    }
  } catch (err) {
    await c.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
  await pool.query("analyze fo_use_spans");
  const per = await pool.query<{ rows: number; items: number }>(
    "select count(*)::int as rows, count(distinct item_id)::int as items from fo_use_days",
  );
  console.log(
    JSON.stringify({
      kept: ins.rowCount,
      items: ids.length,
      past,
      blockStart,
      insertS: Math.round(insMs / 1000),
      totalS: Math.round((performance.now() - at) / 1000),
      dayRows: per.rows[0].rows,
      dayRowsPerItem: Math.round(per.rows[0].rows / Math.max(1, per.rows[0].items)),
    }),
  );
  await pool.end();
  process.exit(0);
}
const c = await pool.connect();
const query = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
const times: [string, number][] = [];
try {
  await c.query("begin");
  await lockItems(c, ids);
  if (past)
    await c.query(
      `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
       select to_char(d, 'YYYY-MM-DD'), i, 'LTP-' || k, 'LTP ' || k, 'h', 'h', 1, 3600, 'sd_card'
       from unnest($1::text[]) i, generate_series($2::date, $3::date - 1, interval '1 day') d, generate_series(1, $4::int) k`,
      [ids, blockStart, today, past],
    );
  // Statistics that include the made-up rows (rolled back with them), as a database holding them would have.
  await c.query("analyze fo_use_days, fo_use_spans");
  const inBlock = (await c.query("select count(*)::int as n from fo_use_days where item_id = any($1) and day >= $2", [ids, blockStart])).rows[0].n;
  c.query = (async (...a: unknown[]) => {
    const at = performance.now();
    const out = await query(...a);
    const sql = String(a[0]);
    const name = sql.includes("prev_d = w.pv")
      ? "prevD"
      : sql.includes("insert into fo_use_spans")
        ? "spans"
        : sql.includes("with ordinality")
          ? "nextUse"
          : sql.includes("join fo_use_days f on f.day = ch.day")
            ? "dayRows"
            : sql.slice(0, 30);
    times.push([name, Math.round(performance.now() - at)]);
    return out;
  }) as typeof c.query;
  for (let i = 1; i <= 2; i++) {
    // Today's day rows of this save: an FO that used each item every day of the block so far, and a new one.
    const fos = [`LTP-${i}`, `LTN-${i}`];
    await query(
      `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
       select $2, i, f, f, 'h', 'h', 1, 0, 'sd_card' from unnest($1::text[]) i, unnest($3::text[]) f
       on conflict (day, item_id, to_id, to_person, hub, from_hub) do update set uses = fo_use_days.uses + 1`,
      [ids, today, fos],
    );
    times.push([`save ${i}`, 0]);
    await refreshSpans(
      c,
      ids.flatMap((item_id) => fos.map((f) => ({ item_id, day: today, row: { to_id: f, to_person: f, hub: "h", from_hub: "h", uses: 1 } }))),
    );
  }
  console.log(JSON.stringify({ items: n, past, blockStart, dayRowsPerItem: +(inBlock / n).toFixed(1), times }));
} finally {
  await query("rollback");
  c.release();
  await pool.end();
}
