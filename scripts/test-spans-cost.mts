// The field usage spans upkeep of a big save (refreshSpans, fo-spans.ts) must cost per changed day row, not per
// item history. It used to reread every day row of each item since the start of the current 128-day span block,
// so a 300-item save went from ~0.5 s to ~17 s as the block filled up (scripts/LOAD-TEST.md, last sections); that
// only showed after weeks of real use. This test catches a change that brings such a step back.
//
// For two history sizes (PAST_SMALL and PAST_LARGE made-up FOs using each of N items on every day of a full
// 128-day block before the save day), each in its own transaction that is rolled back: add the history, build
// its prev_d / spans (full rebuild), analyze, then run two saves of the N items on the block's last day (today's
// rows of an FO that used each item every day before, and of a new FO), as load-test-spans.mts does. Then two
// back-dated changes on days in the middle of the block, which go through the other parts of the upkeep (an FO
// that stops using an item mid-history, its next-use lookup, removed days put back into the "before" picture):
// an edit of an old handover (two FOs that used each item every day lose that day's use, a new FO gains it) and
// a delete (one FO loses another day's use). It counts
// the pages each save's refreshSpans reads (buffer hits + reads, all tables and indexes, this transaction only:
// pg_stat_get_xact_blocks_fetched), so the result does not depend on machine load, and fails when the large
// history costs more than MAX_RATIO times the small one (a reread of the block grows ~10x here). Times are
// printed for information only. Run against a scratch database (run-db-tests.mts); skipped without DATABASE_URL.
import assert from "node:assert/strict";
import { createPool } from "../src/lib/store/postgres";
import { dayText, refreshSpans, spansDiffer, MAX_LVL } from "../src/lib/store/fo-spans";
import { lockItems } from "../src/lib/store/fo-checkouts";

if (!process.env.DATABASE_URL) {
  console.log("test-spans-cost: skipped (no DATABASE_URL)");
  process.exit(0);
}

const N = 40;
const PAST_SMALL = 3;
const PAST_LARGE = 30;
/**
 * Allowed growth of page reads from the small to the large (10x) history. The difference-based upkeep reads
 * ~1.3–1.6x (deeper indexes, a few more pages per lookup; back-dated edits / deletes ~1.6x); rereading the block's day
 * rows read ~9–60x (back-dated edits / deletes ~8.5x).
 */
const MAX_RATIO = 2.5;

// A full 128-day block well in the past: history on its first 127 days, the saves on its last day.
const BLOCK = 2 ** MAX_LVL;
const blockStart = (Math.floor(Date.UTC(2026, 0, 1) / 86_400_000 / BLOCK) - 1) * BLOCK;
const saveDay = dayText(blockStart + BLOCK - 1);
const ids = Array.from({ length: N }, (_, i) => `TSC-I${String(i).padStart(3, "0")}`);

const pool = createPool(process.env.DATABASE_URL);

interface Run {
  past: number;
  rowsPerItem: number;
  saves: { name: string; pages: number; ms: number }[];
}

/** Back-dated changes: days in the middle of the block (well inside the history, next uses the day after). */
const editDay = dayText(blockStart + 61);
const deleteDay = dayText(blockStart + 83);

/** Pages read so far in this transaction, over every table and index of the schema. */
async function pagesRead(c: import("pg").PoolClient): Promise<number> {
  const { rows } = await c.query<{ n: string }>(
    `select coalesce(sum(pg_stat_get_xact_blocks_fetched(c.oid)), 0)::bigint as n
     from pg_class c join pg_namespace s on s.oid = c.relnamespace
     where s.nspname = current_schema() and c.relkind in ('r', 'i', 't')`,
  );
  return Number(rows[0].n);
}

async function run(past: number): Promise<Run> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await lockItems(c, ids);
    await c.query(
      `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
       select to_char(date '1970-01-01' + d, 'YYYY-MM-DD'), i, 'TSC-P' || k, 'TSC P' || k, 'h', 'h', 1, 3600, 'sd_card'
       from unnest($1::text[]) i, generate_series($2::int, $3::int - 1) d, generate_series(1, $4::int) k`,
      [ids, blockStart, blockStart + BLOCK - 1, past],
    );
    // prev_d and spans of the history, as the kept tables would hold them (analyze first: on the empty tables'
    // statistics the full rebuild picks plans that take minutes).
    await c.query("analyze fo_use_days, fo_use_spans");
    await refreshSpans(c, ids.map((item_id) => ({ item_id, day: "" })));
    await c.query("analyze fo_use_days, fo_use_spans");
    const rows = (await c.query("select count(*)::int as n from fo_use_days where item_id = any($1)", [ids])).rows[0].n;
    const saves: Run["saves"] = [];
    /** Pages / ms of refreshSpans for these changes. */
    const measure = async (name: string, changes: Parameters<typeof refreshSpans>[1]) => {
      const before = await pagesRead(c);
      const at = performance.now();
      await refreshSpans(c, changes);
      const ms = Math.round(performance.now() - at);
      // Less the pagesRead query's own catalog reads (measured by running it twice).
      const after = await pagesRead(c);
      const self = (await pagesRead(c)) - after;
      saves.push({ name, pages: after - before - self, ms });
    };
    const row = (f: string, uses: number) => ({ to_id: f, to_person: `TSC ${f.slice(4)}`, hub: "h", from_hub: "h", uses });
    /** Remove FOs' day rows of the items on a day (as a save does at uses = 0); the span changes for them. */
    const remove = async (day: string, fos: string[]) => {
      const { rowCount } = await c.query(
        `delete from fo_use_days where day = $2 and item_id = any($1) and to_id = any($3)`,
        [ids, day, fos],
      );
      assert.equal(rowCount, ids.length * fos.length, `expected every item's ${fos.join(", ")} rows on ${day}`);
      return ids.flatMap((item_id) => fos.map((f) => ({ item_id, day, row: row(f, -1) })));
    };
    for (let i = 1; i <= 2; i++) {
      // Today's day rows of this save: an FO that used each item every day of the block so far, and a new one.
      const fos = [`TSC-P${i}`, `TSC-N${i}`];
      await c.query(
        `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
         select $2, i, f, f, 'h', 'h', 1, 0, 'sd_card' from unnest($1::text[]) i, unnest($3::text[]) f
         on conflict (day, item_id, to_id, to_person, hub, from_hub) do update set uses = fo_use_days.uses + 1`,
        [ids, saveDay, fos],
      );
      await measure(
        `save ${i}`,
        ids.flatMap((item_id) => fos.map((f) => ({ item_id, day: saveDay, row: { to_id: f, to_person: f, hub: "h", from_hub: "h", uses: 1 } }))),
      );
    }
    // Edit of an old handover: TSC-P1 and TSC-P2 no longer used the items on editDay, new FO TSC-E1 did.
    {
      const gone = await remove(editDay, ["TSC-P1", "TSC-P2"]);
      await c.query(
        `insert into fo_use_days (day, item_id, to_id, to_person, hub, from_hub, uses, secs, item_type)
         select $2, i, 'TSC-E1', 'TSC E1', 'h', 'h', 1, 1800, 'sd_card' from unnest($1::text[]) i`,
        [ids, editDay],
      );
      await measure("old edit", [...gone, ...ids.map((item_id) => ({ item_id, day: editDay, row: row("TSC-E1", 1) }))]);
    }
    // Delete of an old handover: TSC-P3 no longer used the items on deleteDay.
    await measure("old delete", await remove(deleteDay, ["TSC-P3"]));
    // The changes measured are real upkeep: the kept rows match a fresh rebuild afterwards.
    assert.deepEqual(await spansDiffer(c, ids), [], "prev_d / spans differ from a rebuild after the changes");
    return { past, rowsPerItem: rows / N, saves };
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}

try {
  const small = await run(PAST_SMALL);
  const large = await run(PAST_LARGE);
  for (const r of [small, large])
    console.log(
      `test-spans-cost: ${N} items, ~${Math.round(r.rowsPerItem)} day rows per item in the block: ` +
        r.saves.map((s) => `${s.name} ${s.pages} pages / ${s.ms} ms`).join(", "),
    );
  assert.ok(large.rowsPerItem >= 5 * small.rowsPerItem, "the large history is not much larger than the small one");
  small.saves.forEach((s, i) => {
    const l = large.saves[i];
    assert.ok(s.pages > 0, `${s.name}: no pages counted (statistics off?)`);
    const ratio = l.pages / s.pages;
    console.log(`test-spans-cost: ${s.name}: ${ratio.toFixed(2)}x the pages with ${(large.rowsPerItem / small.rowsPerItem).toFixed(1)}x the history`);
    assert.ok(
      ratio <= MAX_RATIO,
      `${s.name}: refreshSpans read ${l.pages} pages with ~${Math.round(large.rowsPerItem)} day rows per item but ` +
        `${s.pages} with ~${Math.round(small.rowsPerItem)} (${ratio.toFixed(2)}x, at most ${MAX_RATIO}x allowed): ` +
        `the spans upkeep grows with item history again (rereading the items' day rows?)`,
    );
  });
  console.log("ok   spans upkeep of a big save, or of an old handover's edit / delete, does not grow with item history");
} finally {
  await pool.end();
}
