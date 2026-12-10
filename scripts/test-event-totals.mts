// Event totals (src/lib/store/event-totals.ts) against a real Postgres (DATABASE_URL); skipped without one.
// Checks that every kind of save keeps both totals tables equal to the events, also while a rebuild runs,
// and that an hourly repair and a rebuild running at the same time (two server processes) count each event once.
// The copies (all-time, per day) must always equal their hourly tables added up.
// The regular check (checkRecent) reads in paced pieces, one statement at a time, and waits while pages queue.
// Item type changes racing saves of the same items also leave receipts and the item summaries / rig leaderboard
// equal to the events.
// A new handover (append, or an upsert of only new events) holds no per-item lock while its insert runs, so a
// check-out of the same item does not wait for it; an upsert racing another save of the same event is run again.
// The same handover appended twice at the same moment (or again after it was stored) is stored and counted once;
// an append reusing a stored event's id for a different event is refused whole with a clear error.
// A burst of receipt edits that add rows to shared handovers, racing appends of their new events and item type
// changes, ends with every kept table equal to the events and (almost) no deadlocks.
// Test rows use ids starting with TT- and are removed at the end.
import assert from "node:assert/strict";
import { EventIdTaken, PostgresBackend, createPool } from "../src/lib/store/postgres";
import { holdingSaves } from "../src/lib/store/hold-saves";
import { COPY_PAGING, DAY_TABLES, EventTotals, FIX_CHUNK, TOTAL_TABLES } from "../src/lib/store/event-totals";
import type { Row } from "../src/lib/schema";
import {
  foMatchesEvents,
  receiptSideTablesInStep,
  receiptsMatchEvents,
  summariesMatchEvents,
  totalsCopiesMatch,
  totalsMatchEvents,
} from "./kept-table-checks.js";
import type { Pool } from "pg";
import { holdsAdvisoryKey } from "./advisory-key";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";
import { FO_LOCK_CLASS } from "../src/lib/store/fo-checkouts";

if (!process.env.DATABASE_URL) {
  console.log("test-event-totals: skipped (no DATABASE_URL)");
  process.exit(0);
}
const pool = createPool(process.env.DATABASE_URL);
const a = new PostgresBackend(pool); // two "server processes" sharing the database
const b = new PostgresBackend(pool);

// An IST hour from yesterday (inside checkRecent's two-day window).
const IST = 5.5 * 3600_000;
const HOUR = new Date(Date.now() + IST - 30 * 3600_000).toISOString().slice(0, 13);
const at = (min: number) => `${HOUR}:${String(min).padStart(2, "0")}:00+05:30`;
const NEXT = new Date(Date.parse(`${HOUR}:00:00+05:30`) + 3600_000 + IST).toISOString().slice(0, 13);

const ev = (id: string, item: string, extra: Partial<Row> = {}): Row => ({
  event_id: id, batch_id: `TT-B-${id}`, item_id: item, action: "check_out", from_person: "Hub", to_person: "Asha",
  hub: "TT-HUB", status_after: "with_fo", occurred_at: at(10), recorded_at: at(10), recorded_by: "TT@Example.com",
  note: "", from_id: "", to_id: "TT-P1", from_hub: "TT-HUB0", ...extra,
});
const item = (id: string, type: string): Row => ({ item_id: id, item_type: type, status: "in_stock", current_hub: "TT-HUB" });

// The same hour a day earlier, for edits that move events between days.
const PREV = new Date(Date.parse(`${HOUR}:00:00+05:30`) - 86_400_000 + IST).toISOString().slice(0, 13);
const hourAfter = (h: string) => new Date(Date.parse(`${h}:00:00+05:30`) + 3600_000 + IST).toISOString().slice(0, 13);

/** Both totals tables equal the events of each hour (default: HOUR), per group of every column they keep. */
async function same(label: string, hours: string[] = [HOUR]) {
  for (const h of hours) await sameHour(label, h, hourAfter(h));
  await copiesSame(label);
  console.log(`ok   ${label}`);
}

async function sameHour(label: string, HOUR: string, NEXT: string) {
  await totalsMatchEvents(pool, label, { from: HOUR, to: NEXT });
}

/** Each copy equals its hourly table added up: over all time, or per day. */
async function copiesSame(label: string) {
  await totalsCopiesMatch(pool, label);
}

async function cleanup() {
  const items = await pool.query("select item_id from items where item_id like 'TT-%'");
  for (const r of items.rows) await a.deleteItemAndHistory(r.item_id);
  const evs = await pool.query("select event_id from events where event_id like 'TT-%'");
  for (const r of evs.rows) await a.deleteRow("events", r.event_id);
}

/** A handover as the app saves it (store.commitBatch): events first, then the new items. */
async function save(k: number) {
  await a.append("events", [ev(`TT-S${k}`, `TT-N${k}`, { occurred_at: at(k % 60) })]);
  await a.append("items", [item(`TT-N${k}`, k % 2 ? "rig" : "mobile")]);
  // ...and a receipt edit of that event (moves it to another hub and person).
  await a.upsert("events", [ev(`TT-S${k}`, `TT-N${k}`, { occurred_at: at(k % 60), hub: "TT-HUB2", to_id: "TT-P2" })]);
}

try {
  await cleanup();
  await a.totals.rebuild({ force: true });
  await same("start");

  // Single saves of every kind.
  await a.append("events", [ev("TT-1", "TT-I1"), ev("TT-2", "TT-I1", { occurred_at: at(20) })]);
  await same("events saved before their item exists");
  await a.append("items", [item("TT-I1", "rig")]);
  await same("item added after its events");
  await a.upsert("events", [ev("TT-1", "TT-I1", { hub: "TT-HUB9", recorded_by: "tt@example.com" })]);
  await same("event edited");
  await a.upsert("items", [item("TT-I1", "power_bank")]);
  await same("item type changed");
  await a.deleteRow("events", "TT-2");
  await same("event deleted");
  await a.deleteRow("items", "TT-I1");
  await same("item deleted, its events kept");

  // Saves (new items, receipt edits) while a full rebuild runs: none may fail, and totals still match.
  const rebuilding = b.totals.rebuild({ force: true });
  const saves = Array.from({ length: 12 }, (_, k) => save(k));
  const results = await Promise.allSettled([rebuilding, ...saves]);
  const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(failed.length, 0, `saves or rebuild failed during a rebuild: ${failed.map((f) => f.reason).join("; ")}`);
  assert.ok(await a.totals.ready(), "totals ready after the rebuild");
  await same("saves during a rebuild");

  // An hourly repair and a rebuild at the same time, in two processes: each event counted once.
  await pool.query("update event_totals set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_hubs set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals_hubs where hour = $1 limit 1)", [HOUR]);
  const [repaired] = await Promise.all([a.totals.checkRecent(), b.totals.rebuild({ force: true }), save(40)]);
  console.log(`     repair recounted: ${repaired.join(", ") || "(skipped: the rebuild held the lock)"}`);
  await same("repair and rebuild at the same time");
  // The other order: the repair has the lock first, the rebuild waits for it.
  await pool.query("update event_totals set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_hubs set n = n + 5 where hour = $1 and ctid = (select ctid from event_totals_hubs where hour = $1 limit 1)", [HOUR]);
  const repairing = a.totals.checkRecent();
  // The check reads unlocked in small pieces first; start the rebuild once the repair holds the recount lock.
  for (let i = 0; i < 1000; i++) {
    const held = await pool.query(`select 1 from pg_locks where ${holdsAdvisoryKey("$1::bigint")} and granted`, [REBUILD_LOCKS.eventTotals]);
    if (held.rowCount) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const [repairedFirst] = await Promise.all([repairing, b.totals.rebuild({ force: true }), save(41)]);
  console.log(`     repair recounted: ${repairedFirst.join(", ") || "(none)"}`);
  await same("repair first, rebuild waiting");
  const again = await a.totals.checkRecent();
  assert.deepEqual(again, [], "nothing left to repair");

  // A repair on its own (no rebuild): wrong hourly rows are recounted and the copies end up matching the
  // events too, not the old wrong rows; also when only a per-day copy is wrong.
  await pool.query("update event_totals set n = n + 3 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_hubs set n = n + 3 where hour = $1 and ctid = (select ctid from event_totals_hubs where hour = $1 limit 1)", [HOUR]);
  assert.deepEqual(await a.totals.checkRecent(), [HOUR], "the wrong hour is recounted");
  assert.equal((await a.totals.usable()).copies, true, "copies usable again after the repair");
  await same("repair alone, copies included");
  await pool.query("update event_totals_days_to set n = n + 2 where day = $1 and ctid = (select ctid from event_totals_days_to where day = $1 limit 1)", [HOUR.slice(0, 10)]);
  assert.deepEqual(await a.totals.checkRecent(), [], "no hour to recount when only a copy is wrong");
  await same("wrong per-day copy refilled");
  // The repair reads the differences without holding saves: saves landing meanwhile must still count once.
  await pool.query("update event_totals set n = n + 4 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
  await pool.query("update event_totals_all set n = n - 1 where ctid = (select ctid from event_totals_all limit 1)");
  const [fixed] = await Promise.all([a.totals.checkRecent(), save(44), save(45), save(46)]);
  assert.deepEqual(fixed, [HOUR], "the wrong hour is recounted while saving");
  await same("saves during a repair, wrong all-time copy mended");
  const all = await a.countEvents({}, []);
  assert.equal(all[0].n, (await pool.query("select count(*)::int as n from events")).rows[0].n, "all-time count after the repairs");

  // Whole copies are compared a range of each table's disk blocks at a time: with tiny, odd-sized ranges, range
  // boundaries fall inside groups (a group's hourly rows spread over many ranges), and several wrong groups at
  // once (off by some, missing from the copy, only in the copy) must all be mended exactly.
  const paging = { ...COPY_PAGING };
  Object.assign(COPY_PAGING, { first: 3, min: 1, max: 37 });
  try {
    await pool.query("update event_totals_all set n = n + 2 where ctid in (select ctid from event_totals_all order by n desc limit 3)");
    await pool.query("delete from event_totals_all where ctid = (select ctid from event_totals_all where n > 0 order by n limit 1)");
    await pool.query(
      `insert into event_totals_all (${TOTAL_TABLES[1].cols.join(", ")}, n)
       values (${TOTAL_TABLES[1].cols.map((c) => `'TT-ONLY-${c}'`).join(", ")}, 5)`,
    );
    await pool.query("update event_totals_hubs_all set n = n - 1 where ctid in (select ctid from event_totals_hubs_all order by n desc limit 2)");
    await pool.query("update event_totals_days_from set n = n + 1 where day = $1 and ctid = (select ctid from event_totals_days_from where day = $1 limit 1)", [HOUR.slice(0, 10)]);
    assert.deepEqual(await a.totals.checkRecent(), [], "no hour to recount when only copies are wrong");
    await same("several wrong copy groups mended with tiny pages");
    const only = await pool.query("select count(*)::int as n from event_totals_all where action = 'TT-ONLY-action' and n <> 0");
    assert.equal(only.rows[0].n, 0, "a group only in the copy is taken back to zero");
  } finally {
    Object.assign(COPY_PAGING, paging);
    await pool.query("delete from event_totals_all where action = 'TT-ONLY-action' and n = 0");
  }
  // Only an all-time copy wrong: the two-day check does not look at it, the daily check of every copy mends it,
  // also with saves landing while it reads.
  assert.deepEqual(await a.totals.checkCopies(), [], "nothing for the full check of the copies to mend");
  await pool.query("update event_totals_hubs_all set n = n + 2 where ctid = (select ctid from event_totals_hubs_all limit 1)");
  assert.deepEqual(await a.totals.checkRecent(), [], "no hour to recount when only an all-time copy is wrong");
  const [mendedAll] = await Promise.all([a.totals.checkCopies(), save(47), save(48)]);
  assert.deepEqual(mendedAll, ["event_totals_hubs_all"], "the wrong all-time copy is mended");
  assert.equal((await a.totals.usable()).copies, true, "copies usable again after mending");
  await same("only an all-time copy wrong, mended by the full check");
  // A per-day copy of a day older than the two-day window: mended by the full check too.
  const OLD = new Date(Date.now() + IST - 10 * 86_400_000).toISOString().slice(0, 10);
  await a.append("events", [ev("TT-OLD", "TT-I9", { occurred_at: `${OLD}T10:00:00+05:30`, recorded_at: `${OLD}T10:00:00+05:30` })]);
  await pool.query("update event_totals_days_from set n = n + 1 where day = $1 and ctid = (select ctid from event_totals_days_from where day = $1 limit 1)", [OLD]);
  await pool.query("update event_totals_all set n = n - 1 where ctid = (select ctid from event_totals_all limit 1)");
  assert.deepEqual(await a.totals.checkRecent(), [], "the two-day check does not look at older days");
  assert.deepEqual(await a.totals.checkCopies(), [OLD, "event_totals_all"].sort(), "the old day and the all-time copy are mended");
  await same("old per-day copy and all-time copy mended");
  assert.deepEqual(await a.totals.checkCopies(), [], "nothing left to mend");
  // Scheduling: page loads more than 10 minutes apart, with both checks overdue: the daily check of the copies
  // starts first (it is not starved by the two-day check) and mends an all-time-only error; the next load then
  // starts the two-day check, and the copies check is not due again until a day later.
  await pool.query("update event_totals_hubs_all set n = n + 3 where ctid = (select ctid from event_totals_hubs_all limit 1)");
  const t0 = Date.now() + 25 * 3600_000;
  const first = a.totals.startDueCheck(true, t0);
  assert.equal(first?.kind, "copies", "an overdue daily check goes before the two-day check");
  assert.equal(a.totals.startDueCheck(true, t0), null, "no second check while one runs");
  assert.deepEqual(await first.run, ["event_totals_hubs_all"], "the scheduled daily check mends the all-time copy");
  await same("all-time copy mended by the scheduled daily check");
  const second = a.totals.startDueCheck(true, t0 + 11 * 60_000);
  assert.equal(second?.kind, "recent", "the two-day check runs on the next page load");
  await second.run;
  const third = a.totals.startDueCheck(true, t0 + 22 * 60_000);
  assert.equal(third?.kind, "recent", "the daily check is not due again within the day");
  await third.run;

  // The rule while a repair mends the copies: pages keep counting from the copies during the (long, at millions of events)
  // comparison, showing the numbers they showed before the check. Differences that fit in one held transaction are
  // written together with marking the copies usable, so counts never leave the copies; bigger ones switch counts to
  // the hourly rows only while they are applied, then back. A pool stand-in logs every statement in order and, at
  // each comparison piece, reads whether counts would use the copies (as a page load would at that moment).
  const isWrite = (q: string) => /^(begin|commit|rollback|lock table events, items|select set_config\('lock_timeout'|select pid, virtualtransaction)/.test(q);
  {
    const log: string[] = [];
    const seenDuring: boolean[] = [];
    const copiesUsedNow = async () =>
      (await pool.query("select copies_built from event_totals_state where id = 1")).rows[0].copies_built === true;
    const logged = (run: (...args: unknown[]) => Promise<unknown>) => async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0].replace(/\s+/g, " ").trim().toLowerCase() : "";
      if (/copy_drift/.test(text) && !/^(create|drop)/.test(text)) seenDuring.push(await copiesUsedNow());
      log.push(text);
      return run(...args);
    };
    const wrap = <T extends object>(target: T, onConnect?: boolean): T =>
      new Proxy(target, {
        get(t, p) {
          const v = Reflect.get(t, p);
          if (p === "query") return logged((v as (...a: unknown[]) => Promise<unknown>).bind(t));
          if (p === "connect" && onConnect) return async () => wrap(await (v as () => Promise<object>).call(t));
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    const mender = new EventTotals(wrap(pool, true));
    await pool.query("update event_totals set n = n + 2 where hour = $1 and ctid = (select ctid from event_totals where hour = $1 limit 1)", [HOUR]);
    await pool.query("update event_totals_hubs_all set n = n + 1 where ctid = (select ctid from event_totals_hubs_all limit 1)");
    await pool.query("update event_totals_days_to set n = n + 1 where day = $1 and ctid = (select ctid from event_totals_days_to where day = $1 limit 1)", [HOUR.slice(0, 10)]);
    assert.equal((await a.totals.usable()).copies, true, "copies in use before the repair");
    assert.deepEqual(await mender.checkRecent(), [HOUR], "the wrong hour is recounted");
    assert.ok(seenDuring.length > 0, "the repair compared the whole copies");
    assert.ok(seenDuring.every(Boolean), "pages kept counting from the copies while they were compared");
    assert.ok(!log.some((q) => q.includes("set copies_built = false")), "a small repair never switches the copies off");
    const on = log.findIndex((q) => q.includes("set copies_built = true"));
    const lastCompare = log.findLastIndex((q) => /copy_drift/.test(q) || q.includes("coalesce(a.n, 0) - coalesce(h.n, 0)"));
    assert.ok(on > lastCompare, "copies marked mended after every comparison finished");
    // The copies' differences and the mark are one transaction: atomic, so pages see old or mended numbers.
    const beginAt = log.slice(0, on).findLastIndex((q) => q === "begin");
    const txn = log.slice(beginAt + 1, on);
    assert.ok(!txn.some((q) => q === "commit" || q === "rollback"), "the mark is in the same transaction as the writes");
    const copyWrites = txn.filter((q) => /^insert into event_totals_(hubs_all|all|days_from|days_to) .*json_to_recordset/.test(q));
    assert.equal(copyWrites.length, 2, `both wrong copies written in the transaction that marks them usable: ${txn.join(" | ")}`);
    // Differences are amounts added to rows, as saves add theirs: written without holding saves.
    assert.ok(!log.some((q) => q.startsWith("lock table events, items")), "the repair never holds saves");
    assert.equal((await a.totals.usable()).copies, true, "copies in use again after the repair");
    await same("copies mended; pages used them during the comparison");
    console.log(`ok   copies used throughout a small repair (${seenDuring.length} comparison pieces), written and marked in one transaction, saves never held`);

    // Differences bigger than one held transaction: counts leave the copies only while they are written, chunk by chunk.
    log.length = 0;
    seenDuring.length = 0;
    const chunk = FIX_CHUNK.rows;
    FIX_CHUNK.rows = 1;
    try {
      await pool.query("update event_totals_all set n = n + 1 where ctid in (select ctid from event_totals_all order by n desc limit 2)");
      await pool.query("update event_totals_days_to set n = n + 1 where day = $1 and ctid = (select ctid from event_totals_days_to where day = $1 limit 1)", [HOUR.slice(0, 10)]);
      assert.deepEqual(await mender.checkRecent(), [], "no hour to recount when only copies are wrong");
    } finally {
      FIX_CHUNK.rows = chunk;
    }
    assert.ok(seenDuring.length > 0 && seenDuring.every(Boolean), "pages kept counting from the copies while they were compared");
    const off = log.findIndex((q) => q.includes("set copies_built = false"));
    const onAgain = log.findIndex((q) => q.includes("set copies_built = true"));
    const lastCmp = log.findLastIndex((q) => /copy_drift/.test(q) || q.includes("coalesce(a.n, 0) - coalesce(h.n, 0)"));
    assert.ok(off > lastCmp, "copies switched off only after every comparison finished");
    assert.ok(onAgain > off, "copies switched back on after the differences were applied");
    const between = log.slice(off + 1, onAgain).filter((q) => !isWrite(q));
    assert.ok(
      between.every((q) => /json_to_recordset/.test(q)),
      `only the differences are written while the copies are off: ${between.filter((q) => !/json_to_recordset/.test(q)).join(" | ")}`,
    );
    assert.equal(between.length, 3, "one row per transaction");
    assert.ok(!log.some((q) => q.startsWith("lock table events, items")), "the chunked repair never holds saves");
    assert.equal((await a.totals.usable()).copies, true, "copies in use again after the chunked repair");
    await same("copies mended in several chunks");
    console.log(`ok   a bigger repair switches the copies off only for its ${between.length} writes`);
  }

  // First use after the copies were added (or emptied): they are filled from the hourly tables, with saves
  // going on meanwhile, and counts use them only once filled.
  await pool.query("update event_totals_state set copies_built = false where id = 1");
  for (const t of ["event_totals_all", "event_totals_hubs_all", ...DAY_TABLES.map((d) => d.table)]) await pool.query(`delete from ${t}`);
  // The fill must never make saves wait for long: it never holds saves (lock table events, items), even though a
  // first fill writes many chunks; it writes the differences in short transactions of at most FIX_CHUNK rows that
  // lock only the rows they write. A pool stand-in records each such transaction (rows applied, how long it took)
  // and every request to hold saves (also from the zero-row prune that follows the fill), and saves keep running
  // alongside, each step timed. Only the fill is timed: the prune's deletes and anything after the fill's last
  // transaction (the one marking the copies filled) are left out.
  const held: { rows: number; ms: number }[] = [];
  let holds = 0;
  let fillEnd = Infinity;
  const watchedFill = new Proxy(pool, {
    get(target, prop) {
      if (prop !== "connect") {
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return async () => {
        const client = await target.connect();
        let txn: { rows: number; start: number; holding: boolean; fill: boolean; filled: boolean } | null = null;
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return new Proxy(client, {
          get(c, p) {
            if (p !== "query") {
              const v = Reflect.get(c, p);
              return typeof v === "function" ? v.bind(c) : v;
            }
            return async (...args: unknown[]) => {
              const text = typeof args[0] === "string" ? args[0].trim().toLowerCase() : "";
              if (text.startsWith("begin")) txn = { rows: 0, start: performance.now(), holding: false, fill: true, filled: false };
              if (/^lock table events, items/.test(text)) holds++;
              // A transaction writing differences (it sets its bounded row-lock wait first).
              if (txn && /^select set_config\('lock_timeout'/.test(text)) txn.holding = true;
              if (txn?.holding && /^delete from/.test(text)) txn.fill = false; // the prune's held deletes
              if (txn?.holding && /copies_built = true/.test(text)) txn.filled = true;
              if (txn?.holding && Array.isArray(args[1])) {
                for (const p of args[1]) {
                  if (typeof p === "string" && p.startsWith("[")) txn.rows += (JSON.parse(p) as unknown[]).length;
                }
              }
              let ok = false;
              try {
                const res = await query(...args);
                ok = true;
                return res;
              } finally {
                if (txn && (text === "commit" || text === "rollback")) {
                  if (txn.holding && txn.fill && text === "commit") held.push({ rows: txn.rows, ms: performance.now() - txn.start });
                  if (txn.filled && ok && text === "commit") fillEnd = performance.now();
                  txn = null;
                }
              }
            };
          },
        });
      };
    },
  });
  const filler = new EventTotals(watchedFill);
  // Asking whether the copies are usable starts the fill in the background (here, on the watched process).
  assert.equal((await filler.usable()).copies, false, "copies not used before they are filled");
  const steps: { start: number; ms: number }[] = [];
  const timed = async (fn: () => Promise<unknown>) => {
    const t = performance.now();
    await fn();
    steps.push({ start: t, ms: performance.now() - t });
  };
  // Tiny chunks, so the fill writes many of them (as a first fill at full scale does) while saves go on.
  const fullChunk = FIX_CHUNK.rows;
  const fillChunk = 4;
  FIX_CHUNK.rows = fillChunk;
  const filling = filler.fillCopies();
  // The second process starts once the first holds the recount lock: it waits, then finds the copies filled.
  for (let i = 0; i < 1000; i++) {
    const got = await pool.query(`select 1 from pg_locks where ${holdsAdvisoryKey("$1::bigint")} and granted`, [REBUILD_LOCKS.eventTotals]);
    if (got.rowCount) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  let fillDone = false;
  const both = Promise.all([filling, b.totals.fillCopies()]).finally(() => {
    fillDone = true;
  });
  const saving = (async () => {
    for (let k = 0; !fillDone || k < 2; k++) {
      const id = 300 + k;
      await timed(() => a.append("events", [ev(`TT-S${id}`, `TT-N${id}`, { occurred_at: at(id % 60) })]));
      await timed(() => a.append("items", [item(`TT-N${id}`, id % 2 ? "rig" : "mobile")]));
      await timed(() =>
        a.upsert("events", [ev(`TT-S${id}`, `TT-N${id}`, { occurred_at: at(id % 60), hub: "TT-HUB2", to_id: "TT-P2" })]),
      );
    }
  })();
  try {
    await Promise.all([both, saving]);
  } finally {
    FIX_CHUNK.rows = fullChunk;
  }
  assert.equal(holds, 0, `the fill (or its prune) held saves ${holds} times`);
  assert.ok(held.length > 0, "the fill applied its rows in short transactions");
  const most = Math.max(...held.map((h) => h.rows));
  // A fixed cap, so raising FIX_CHUNK (bigger transactions keep rows locked longer) fails here too.
  assert.ok(FIX_CHUNK.rows <= 2_000, `FIX_CHUNK is ${FIX_CHUNK.rows}: transactions of more than 2,000 rows keep rows locked too long`);
  assert.ok(most <= fillChunk, `a transaction applied ${most} rows (at most ${fillChunk})`);
  const applied = held.reduce((s, h) => s + h.rows, 0);
  assert.ok(applied > fillChunk && held.length > 1, `${applied} rows applied in ${held.length} transaction(s): the fill should take several`);
  const longestHold = Math.max(...held.map((h) => h.ms));
  assert.ok(fillEnd < Infinity, "the fill marked the copies filled");
  const stepMs = steps.filter((st) => st.start < fillEnd).map((st) => st.ms);
  assert.ok(stepMs.length > 0, "saves ran while the copies were filled");
  const slowest = Math.max(...stepMs);
  assert.ok(slowest <= 300, `a save step waited ${Math.round(slowest)} ms while the copies were filled (at most 300 ms)`);
  console.log(
    `ok   copies filled in ${held.length} transactions without holding saves (${applied} rows, at most ${most} each, longest ${Math.round(longestHold)} ms); ` +
      `${stepMs.length} save steps alongside, slowest ${Math.round(slowest)} ms`,
  );
  assert.equal((await a.totals.usable()).copies, true, "copies used once filled");
  await same("copies filled while saving");
  // Counts read from the copies equal counts straight from the events.
  const total = await a.countEvents({}, []);
  const direct = await pool.query("select count(*)::int as n from events");
  assert.equal(total[0].n, direct.rows[0].n, "all-time count from the copies equals the events");
  const day = HOUR.slice(0, 10);
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const range = { since: `${day}T00:00:00+05:30`, until: `${next}T00:00:00+05:30`, actions: ["check_out"] };
  for (const by of [["to_id", "to_person"], ["from_id", "from_person", "day"]] as const) {
    const fromCopies = await a.countEvents(range, by);
    const raw = await pool.query(
      `select ${by.map((d) => (d === "day" ? "substr(occurred_at, 1, 10)" : d)).join(", ")}, count(*)::int as n from events
       where occurred_at >= $1 and occurred_at < $2 and action = 'check_out' group by ${by.map((_, i) => i + 1).join(", ")}`,
      [range.since, range.until],
    );
    const key = (r: Record<string, unknown>) => by.map((d) => String(r[d] ?? "")).join("|") + `=${r.n}`;
    const rawKeys = raw.rows.map((r) => key({ ...r, day: r.substr })).sort();
    assert.deepEqual(fromCopies.map(key).sort(), rawKeys, `a day's counts by ${by.join(", ")} from the copies equal the events`);
  }
  console.log("ok   counts from the copies equal the events");

  // Edits leave copy rows at zero (each save's edit moves its event off the TT-HUB group); removing them keeps
  // the copies equal to the events, also while saves move some of those zero rows back off zero meanwhile.
  const copyTables = ["event_totals_all", "event_totals_hubs_all", ...DAY_TABLES.map((d) => d.table)];
  const zeroRows = async () => {
    let n = 0;
    for (const t of copyTables) n += (await pool.query(`select count(*)::int as n from ${t} where n = 0`)).rows[0].n;
    return n;
  };
  for (let k = 50; k < 54; k++) await save(k);
  assert.ok((await zeroRows()) > 0, "edits leave zero rows in the copies");
  const revive = (k: number) => a.append("events", [ev(`TT-R${k}`, `TT-N50`, { occurred_at: at(k % 60) })]);
  const [removedWhileSaving] = await Promise.all([a.totals.pruneZeroRows(), revive(1), revive(2), save(54), revive(3)]);
  await same("zero rows removed while saving");
  const removedAfter = await a.totals.pruneZeroRows();
  assert.ok(removedWhileSaving + removedAfter > 0, "zero rows were removed");
  assert.equal(await zeroRows(), 0, "no zero rows left in the copies");
  await same("zero rows removed");
  const afterPrune = await a.countEvents({}, []);
  assert.equal(afterPrune[0].n, (await pool.query("select count(*)::int as n from events")).rows[0].n, "all-time count after removing zero rows");
  console.log(`ok   ${removedWhileSaving + removedAfter} zero rows removed from the copies, counts unchanged`);

  // A transaction that holds saves waits only briefly for a slow save already writing: saves that start meanwhile
  // must not queue behind its lock request for as long as that slow save runs. A stand-in "slow save" keeps
  // events locked for writing for 800 ms; a real save started meanwhile goes through, and the held transaction
  // still runs once the slow save is done.
  const slowSave = await pool.connect();
  const holder = await pool.connect(); // stands in for the recount lock's connection (holds run on it)
  try {
    await slowSave.query("begin");
    await slowSave.query("lock table events, items in row exclusive mode");
    const slowStart = performance.now();
    let heldAt = 0;
    const holding = holdingSaves(holder, async () => {
      heldAt = performance.now();
    });
    // The slow save ends on its own timer, so a save stuck behind the hold's request fails the check, not hangs.
    let releasedAt = 0;
    const release = (async () => {
      await new Promise((r) => setTimeout(r, Math.max(0, slowStart + 800 - performance.now())));
      releasedAt = performance.now();
      await slowSave.query("commit");
    })();
    await new Promise((r) => setTimeout(r, 60));
    const t = performance.now();
    await a.append("events", [ev("TT-W1", "TT-N50", { occurred_at: at(55) })]);
    const savedMs = performance.now() - t;
    await release;
    await holding;
    assert.ok(heldAt >= releasedAt, "the held transaction ran after the slow save finished");
    assert.ok(savedMs < 400, `a save waited ${Math.round(savedMs)} ms behind a held transaction's lock request (slow save: 800 ms)`);
    console.log(`ok   a save started behind a waiting hold went through in ${Math.round(savedMs)} ms (slow save in flight: 800 ms)`);
  } finally {
    await slowSave.query("rollback").catch(() => undefined);
    slowSave.release();
    holder.release();
  }
  await same("save while a hold waited");

  // Differences are written without holding saves, so a slow save writing one of their rows must not make other
  // saves wait for it: the write locks its rows in key order, waits only briefly (bounded try) for the slow save's
  // row, then lets go of the rows it had and tries again. A stand-in "slow save" keeps a later all-time copy row
  // locked for 1.2 s; a real save of an earlier row (one the write already locked) goes through meanwhile.
  {
    await a.append("events", [ev("TT-X0", "TT-N50", { occurred_at: at(56) })]);
    const hubCols = TOTAL_TABLES[0].cols as readonly string[];
    const first = await pool.query<Record<string, string>>(
      `select ${hubCols.join(", ")} from event_totals_hubs_all where action = 'check_out' and hub = 'TT-HUB' and from_hub = 'TT-HUB0' and n > 0 limit 1`,
    );
    assert.equal(first.rowCount, 1, "the save's all-time row exists");
    const later: Record<string, string> = { ...first.rows[0], hub: "TT-ZZ-LOCKED", from_hub: "TT-ZZ-LOCKED" };
    await pool.query(
      `insert into event_totals_hubs_all (${hubCols.join(", ")}, n) values (${hubCols.map((_, i) => `$${i + 1}`).join(", ")}, 0)`,
      hubCols.map((c) => later[c]),
    );
    const slow = await pool.connect();
    const writer = await pool.connect(); // stands in for the recount lock's connection (writes run on it)
    try {
      await slow.query("begin");
      await slow.query(`select 1 from event_totals_hubs_all where hub = 'TT-ZZ-LOCKED' for update`);
      const slowStart = performance.now();
      let releasedAt = 0;
      const release = (async () => {
        await new Promise((r) => setTimeout(r, 1_200));
        releasedAt = performance.now();
        await slow.query("commit");
      })();
      // Zero differences: the write takes both rows' locks without changing a count.
      const fix = (a.totals as unknown as { fixRows(l: unknown, d: unknown, o: object): Promise<number> }).fixRows(
        writer,
        [{ table: "event_totals_hubs_all", cols: [...hubCols], rows: [{ ...first.rows[0], d: "0" }, { ...later, d: "0" }] }],
        {},
      );
      let fixedAt = 0;
      const fixing = fix.then(() => (fixedAt = performance.now()));
      await new Promise((r) => setTimeout(r, 150));
      const saves: number[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = performance.now();
        await a.append("events", [ev(`TT-X${k}`, "TT-N50", { occurred_at: at(56) })]);
        saves.push(performance.now() - t);
      }
      await release;
      await fixing;
      assert.ok(fixedAt >= releasedAt, "the write finished once the slow save's row was free");
      assert.ok(releasedAt - slowStart >= 1_150, "the slow save held its row for the whole time");
      const slowest = Math.max(...saves);
      assert.ok(slowest < 600, `a save waited ${Math.round(slowest)} ms behind a write of differences (slow save on another row: 1.2 s)`);
      console.log(`ok   saves went on while a write of differences waited for a slow save's row (slowest ${Math.round(slowest)} ms)`);
    } finally {
      await slow.query("rollback").catch(() => undefined);
      slow.release();
      writer.release();
      await pool.query("delete from event_totals_hubs_all where hub = 'TT-ZZ-LOCKED'");
    }
    await same("saves during a write of differences");
  }

  // The regular check must not compete with page loads: it reads in small paced pieces, one statement at a
  // time, and waits while requests are queued for a database connection. A pool stand-in records each
  // statement and lets the test pretend pages are waiting.
  const probe = { waiting: 0, inFlight: 0, maxInFlight: 0, connects: 0, runs: [] as { start: number; end: number }[] };
  const watched = {
    get waitingCount() {
      return probe.waiting;
    },
    async query(...args: Parameters<Pool["query"]>) {
      const run = { start: performance.now(), end: 0 };
      probe.runs.push(run);
      probe.maxInFlight = Math.max(probe.maxInFlight, ++probe.inFlight);
      try {
        return await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
      } finally {
        probe.inFlight--;
        run.end = performance.now();
      }
    },
    connect() {
      probe.connects++;
      return pool.connect();
    },
  } as unknown as Pool;
  const checker = new EventTotals(watched);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Pages waiting before the check starts: it issues nothing until they are served.
  probe.waiting = 1;
  const checking = checker.checkRecent();
  await wait(400);
  assert.equal(probe.runs.length, 0, "the check waits while pages are queued for a connection");
  probe.waiting = 0;
  // Pages start waiting part way through: at most the statement already started finishes, then it waits again.
  while (probe.runs.length < 5) await wait(2);
  probe.waiting = 1;
  const startedBefore = probe.runs.length;
  await wait(400);
  assert.ok(probe.runs.length <= startedBefore + 1, `the check kept reading while pages waited (${probe.runs.length - startedBefore} more statements)`);
  probe.waiting = 0;
  assert.deepEqual(await checking, [], "nothing to repair");

  assert.ok(probe.runs.length >= 10, `the check reads in many small pieces (${probe.runs.length} statements)`);
  assert.equal(probe.maxInFlight, 1, `the check ran ${probe.maxInFlight} statements at once`);
  assert.equal(probe.connects, 0, "a clean check never holds a connection of its own");
  // Paced: after each statement the check rests at least as long as it took (timers may fire ~1 ms early).
  for (let i = 1; i < probe.runs.length; i++) {
    const took = probe.runs[i - 1].end - probe.runs[i - 1].start;
    const rest = probe.runs[i].start - probe.runs[i - 1].end;
    assert.ok(rest >= Math.max(5, took) - 2, `statement ${i} started ${rest.toFixed(1)} ms after one that took ${took.toFixed(1)} ms`);
  }
  console.log(`ok   the check reads in ${probe.runs.length} paced statements, one at a time, and waits for pages`);

  // The deadlock retry itself (PostgresBackend.tx): two saves that lock the same two rows in opposite orders
  // really deadlock; Postgres rolls one back and it is run again, so both succeed.
  const tx = (b as unknown as { tx<T>(fn: (c: import("pg").PoolClient) => Promise<T>): Promise<T> }).tx.bind(b);
  await a.append("events", [ev("TT-D1", "TT-DI"), ev("TT-D2", "TT-DI")]);
  const retriesBefore = b.deadlockRetries;
  let firstDone = 0;
  let release!: () => void;
  const bothFirst = new Promise<void>((r) => (release = r));
  const runs = { ab: 0, ba: 0 };
  const crossed = (first: string, second: string, key: "ab" | "ba") =>
    tx(async (client) => {
      runs[key]++;
      await client.query("update events set note = $2 where event_id = $1", [first, key]);
      if (++firstDone === 2) release();
      await bothFirst; // already settled on a re-run
      await client.query("update events set note = $2 where event_id = $1", [second, key]);
    });
  const crossedResults = await Promise.allSettled([crossed("TT-D1", "TT-D2", "ab"), crossed("TT-D2", "TT-D1", "ba")]);
  assert.deepEqual(crossedResults.map((r) => r.status), ["fulfilled", "fulfilled"], "both deadlocked saves succeed");
  assert.equal(runs.ab + runs.ba, 3, "exactly one of the deadlocked saves ran again");
  assert.equal(b.deadlockRetries - retriesBefore, 1, "the retry is counted");
  // A deadlock every time gives up after 5 tries; any other error is not retried.
  let tries = 0;
  const always = Object.assign(new Error("deadlock detected"), { code: "40P01" });
  await assert.rejects(tx(async () => { tries++; throw always; }), /deadlock detected/);
  assert.equal(tries, 5, "a save that keeps deadlocking is tried 5 times, then the error is shown");
  tries = 0;
  await assert.rejects(tx(async () => { tries++; throw Object.assign(new Error("other"), { code: "23505" }); }), /other/);
  assert.equal(tries, 1, "other errors are not retried");
  console.log("ok   a deadlocked save runs again; gives up after 5 tries; other errors not retried");

  // A burst of simultaneous receipt edits of the same events: different people, hubs, recorders and days
  // (each edit moves events between two days and touches several at once, in different orders, so their
  // totals rows and per-day / all-time copies are updated in clashing orders). None may fail.
  const people = [["TT-P1", "Asha"], ["TT-P2", "Ravi"], ["TT-P3", "Meena"], ["TT-P4", "Kiran"]];
  const hubs = ["TT-HUB", "TT-HUB2", "TT-HUB3"];
  const burstItems = ["TT-C1", "TT-C2", "TT-C3"];
  await a.append("items", burstItems.map((id, i) => item(id, ["rig", "mobile", "power_bank"][i])));
  const burstEvent = (n: number, k: number): Row => {
    const [toId, toPerson] = people[(n + k) % people.length];
    const [fromId, fromPerson] = people[(n + 2 * k + 1) % people.length];
    const day = (n + k) % 2 ? PREV : HOUR;
    return ev(`TT-C${n}`, burstItems[n % burstItems.length], {
      batch_id: `TT-CB${n % 3}`, occurred_at: `${day}:${String((n * 7 + k) % 60).padStart(2, "0")}:00+05:30`,
      hub: hubs[(n + k) % hubs.length], from_hub: hubs[(n + k + 1) % hubs.length],
      to_id: toId, to_person: toPerson, from_id: fromId, from_person: fromPerson,
      recorded_by: `TT-U${k % 5}@Example.com`, action: k % 3 ? "check_out" : "check_in",
      status_after: k % 3 ? "with_fo" : "in_stock",
    });
  };
  const burstIds = Array.from({ length: 8 }, (_, n) => n);
  await a.append("events", burstIds.map((n) => burstEvent(n, 0)));
  await same("burst events saved", [HOUR, PREV]);
  const burstBefore = a.deadlockRetries;
  const edits = Array.from({ length: 48 }, (_, k) => {
    // 3–5 of the 8 events per edit, starting at a different one and going either way round.
    const size = 3 + (k % 3);
    const pick = Array.from({ length: size }, (_, j) => (k + (k % 2 ? -j : j) * 3 + 64) % 8);
    return a.upsert("events", [...new Set(pick)].map((n) => burstEvent(n, k + 1)));
  });
  const editResults = await Promise.allSettled(edits);
  const editFailed = editResults.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(editFailed.length, 0, `simultaneous edits failed: ${editFailed.map((f) => f.reason).join("; ")}`);
  console.log(`     ${edits.length} simultaneous edits, ${a.deadlockRetries - burstBefore} deadlock(s) retried`);
  await same("simultaneous receipt edits", [HOUR, PREV]);
  const burstAll = await a.countEvents({}, []);
  assert.equal(burstAll[0].n, (await pool.query("select count(*)::int as n from events")).rows[0].n, "all-time count after the burst");

  // A burst of receipt edits that add rows to shared handovers (mixed upserts: edit stored events and add new
  // ones), all at once, racing appends of the same new events and item type changes of the same items. Each
  // pair of edits adds the same new events (one runs after the other: both lock those event ids), while an
  // append stores one of them too; whichever is first, the others must replace it as an edit (SaveRaced) or,
  // for the append, be refused whole (EventIdTaken). Edits alternate between editing events of items Q0-Q2 while adding
  // rows for Q3-Q5, and the other way round, so they lock the same items as "old" and "new" in crossed orders:
  // only one sorted lock call over all their items (write) keeps them from deadlocking, and only inserting the
  // new rows before that lock keeps an append of the same event (which inserts, then locks its item) from
  // deadlocking with them. Each deadlock is run again, so both regressions show up as many deadlocks (or saves
  // giving up after 5 tries); a normal burst has at most a couple (totals rows, see the burst above).
  {
    const qItems = Array.from({ length: 6 }, (_, k) => `TT-Q${k}`);
    const qBatches = ["TT-QB0", "TT-QB1", "TT-QB2"];
    const qTypes = ["rig", "mobile", "power_bank"];
    await a.append("items", qItems.map((id, k) => item(id, qTypes[k % 3])));
    const qEvent = (id: string, itemIdx: number, n: number, k: number): Row => {
      const [toId, toPerson] = people[(n + k) % people.length];
      return ev(id, qItems[itemIdx], {
        batch_id: qBatches[(n + k) % qBatches.length],
        occurred_at: `${(n + k) % 2 ? PREV : HOUR}:${String((n * 7 + k) % 60).padStart(2, "0")}:00+05:30`,
        hub: hubs[(n + k) % hubs.length], to_id: toId, to_person: toPerson,
      });
    };
    // Two stored events per item: TT-Q-E{n} is on item n % 6.
    const qStored = (n: number, k: number) => qEvent(`TT-Q-E${n}`, n % 6, n, k);
    await a.append("events", Array.from({ length: 12 }, (_, n) => qStored(n, 0)));
    const deadlocksBefore = a.deadlockRetries + b.deadlockRetries;
    const racesBefore = a.raceRetries + b.raceRetries;
    let refused = 0; // racing appends refused because an edit stored their new event first
    let saves = 0;
    const ROUNDS = 3;
    const EDITS = 24;
    for (let round = 0; round < ROUNDS; round++) {
      const work: Promise<unknown>[] = [];
      for (let k = 0; k < EDITS; k++) {
        const g = Math.floor(k / 2);
        const low = k % 2 === 0; // edits events of Q0-Q2 and adds rows for Q3-Q5, else the other way round
        const editItems = low ? [0, 1, 2] : [3, 4, 5];
        const addItems = low ? [3, 4, 5] : [0, 1, 2];
        const edited = editItems.map((i) => qStored(i + 6 * ((k >> 1) % 2), round * EDITS + k + 1));
        // The pair's new events: on items of the "add" group, the first shared by both edits of the pair.
        const added = [0, 1].map((j) => qEvent(`TT-Q-N${round}-${g}-${j}`, addItems[(g + j) % 3], g + j, round + k));
        const rows = k % 4 < 2 ? [...edited, ...added] : [...added, ...edited.reverse()];
        work.push((k % 3 ? a : b).upsert("events", rows));
        if (k % 2 === 0) {
          // An append of the pair's first new event (same id and item), as a second device saving it, in a
          // handover with a row for every burst item: it holds that event's new row while it waits for the
          // item locks the edits hold, which is when an edit that locked its items first would deadlock with it.
          const handover = [
            qEvent(`TT-Q-N${round}-${g}-0`, addItems[g % 3], g, 99),
            ...qItems.map((_, i) => qEvent(`TT-Q-A${round}-${g}-${i}`, i, g + i, 99)),
          ];
          work.push(
            a.append("events", handover).catch((err: unknown) => {
              // Its event id is already a different event (an edit stored it first): refused whole.
              if (!(err instanceof EventIdTaken)) throw err;
              refused++;
            }),
          );
        }
        if (k % 6 === 5) {
          const i = (k + round) % 6;
          work.push(b.upsert("items", [item(qItems[i], qTypes[(i + round + 1) % 3])]));
        }
      }
      saves += work.length;
      const results = await Promise.allSettled(work);
      const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      assert.equal(failed.length, 0, `round ${round + 1}: clashing saves failed: ${failed.map((f) => f.reason).join("; ")}`);
    }
    const deadlocks = a.deadlockRetries + b.deadlockRetries - deadlocksBefore;
    const races = a.raceRetries + b.raceRetries - racesBefore;
    console.log(`     ${saves} clashing saves: ${deadlocks} deadlock(s) and ${races} raced insert(s) run again, ${refused} duplicate append(s) refused`);
    assert.ok(races > 0, "no edit's new event was stored first by a racing append: the burst did not race the inserts");
    assert.ok(deadlocks <= 3, `${deadlocks} deadlocks among receipt edits adding rows (item locks out of order, or taken before the insert?)`);
    const label = "receipt edits adding rows to shared handovers, racing appends and item type changes";
    await same(label, [HOUR, PREV]);
    await foMatchesEvents(pool, `${label}, field usage`, "TT-");
    const boardRows = await summariesMatchEvents(a, pool, label, "TT-", [["TT-P1"], ["TT-P2", "TT-P3"], ["TT-P4"]]);
    assert.ok(boardRows > 0, `${label}: leaderboard rows to compare`);
    await receiptSideTablesInStep(pool, label);
    const added = (await pool.query("select count(*)::int as n from events where event_id like 'TT-Q-N%'")).rows[0].n;
    assert.equal(added, ROUNDS * EDITS, `${label}: every new event stored once`);
    for (const itemTypes of [undefined, ["rig"], ["mobile"], ["power_bank"]]) {
      const page = await receiptsMatchEvents(a, `${label} ${JSON.stringify(itemTypes)} receipts`, {
        itemTypes, pool: {}, batchIds: qBatches, limit: 100_000, offset: 0,
      });
      assert.ok(page.total > 0, `${label} ${JSON.stringify(itemTypes)}: receipts to compare`);
    }
    console.log(`ok   ${label}: totals, field usage, item summaries and receipts equal the events`);
  }

  // Item type changes while other saves add events of the same items (a handover's second step upserts its items;
  // a row without item_type changes a rig to an SD card). A type change takes the item's events off one type's
  // totals and adds them to the other's; an event added in between was counted twice or under the old type
  // (seen as 2 wrong groups in test-rebuild-saves) until both took the item's lock before counting.
  {
    const typeItems = Array.from({ length: 4 }, (_, k) => `TT-T${k}`);
    await a.append("items", typeItems.map((id) => item(id, "rig")));
    let stop = false;
    const adders = Array.from({ length: 3 }, async (_, s) => {
      for (let k = s; k < 150; k += 3) {
        await a.append("events", [ev(`TT-TE${k}`, typeItems[k % typeItems.length], { batch_id: `TT-TB${k}`, occurred_at: at(k % 60) })]);
      }
    });
    const flippers = Array.from({ length: 2 }, async (_, s) => {
      for (let k = s; !stop; k += 2) {
        await b.upsert("items", [item(typeItems[k % typeItems.length], k % 4 < 2 ? "mobile" : "rig")]);
      }
    });
    await Promise.all(adders).finally(() => (stop = true));
    await Promise.all(flippers);
    await same("item types changed while events of the same items were saved");
  }

  // The same race for receipts (split by item type, refreshBatches) and the item summaries / rig leaderboard
  // (summaries.typesChanged): types flip between rig, mobile and SD card (a row without item_type) while other
  // saves add handovers of several of the same items, edit them and delete some. A later recount of an item (a
  // person edit, a delete) would hide a wrong leaderboard, so each round ends with a last type change of every
  // flipping item (to a non-rig type, then to its final type) that only races new handovers and edits that
  // recount nothing: a note change, or a move to another receipt (neither takes the totals / field usage item
  // locks). Three rounds, each ending with different final types.
  {
    const raceItems = Array.from({ length: 6 }, (_, k) => `TT-R${k}`);
    const raceBatches = new Set<string>();
    const types = ["mobile", "", "rig"];
    for (let round = 0; round < 3; round++) {
      await a.upsert("items", raceItems.map((id) => item(id, "rig")));
      let adding = true; // first phase: everything at once
      let flipping = true; // second phase: the last type changes
      // Handovers of the second phase are the newest (minute 59, like saves happening now): a back-dated one
      // recounts its rigs' leaderboard and would hide a wrong one.
      const handover = (k: number) => {
        const batch = `TT-RB${round}-${k}`;
        raceBatches.add(batch);
        return [0, 1, 2].map((j) => ev(`TT-RE${round}-${k}-${j}`, raceItems[(k + j * 2) % raceItems.length], {
          batch_id: batch, occurred_at: at(k < 60 ? (k + j) % 59 : 59), to_id: `TT-P${1 + (k % 3)}`, to_person: `Person ${k % 3}`,
        }));
      };
      const adders = Array.from({ length: 2 }, async (_, s) => {
        for (let k = s; k < 60; k += 2) await a.append("events", handover(k));
      });
      const lateAdder = (async () => {
        for (let k = 60; flipping; k++) await a.append("events", handover(k));
      })();
      const editors = Array.from({ length: 2 }, async (_, s) => {
        for (let k = s; flipping; k += 2) {
          const n = (await pool.query<{ event_id: string }>(
            "select event_id from events where event_id like $1 order by event_id", [`TT-RE${round}-%`],
          )).rows.map((r) => r.event_id);
          if (!n.length) continue;
          const id = n[(k * 7) % n.length];
          const [, kk, jj] = /^TT-RE\d+-(\d+)-(\d+)$/.exec(id)!.map(Number);
          const base = handover(kk)[jj];
          const kind = adding ? k % 4 : k % 2;
          if (kind === 0) await b.upsert("events", [{ ...base, note: `edit ${k}` }]);
          else if (kind === 1) await b.upsert("events", [{ ...base, batch_id: `TT-RB${round}-${(kk + 1) % 60}`, note: `moved ${k}` }]);
          else if (kind === 2) await b.upsert("events", [{ ...base, to_id: `TT-P${1 + (k % 2)}`, hub: k % 2 ? "TT-HUB2" : "TT-HUB" }]);
          else await b.deleteRow("events", id);
        }
      });
      const flippers = Array.from({ length: 2 }, async (_, s) => {
        for (let k = s; adding; k += 2) {
          const id = raceItems[k % raceItems.length];
          // Two items stay rigs (so the leaderboard is never empty) but are still saved; the others flip.
          await b.upsert("items", [item(id, k % raceItems.length < 2 ? "rig" : types[(k + round) % 3])]);
        }
      });
      await Promise.all(adders).finally(() => (adding = false));
      await Promise.all(flippers);
      // The last type changes, one item at a time in two flippers, while new handovers and edits go on.
      const finalType = (k: number) => types[(k + round) % 3];
      await Promise.all([[2, 4], [3, 5]].map(async (ks) => {
        for (const k of ks) {
          await b.upsert("items", [item(raceItems[k], "mobile")]);
          await b.upsert("items", [item(raceItems[k], finalType(k))]);
        }
      })).finally(() => (flipping = false));
      await Promise.all([lateAdder, ...editors]);
      const label = `round ${round + 1}: item types changed while handovers of the same items were saved, edited and deleted`;
      await same(label);
      const boardRows = await summariesMatchEvents(a, pool, label, "TT-", [["TT-P1"], ["TT-P2", "TT-P3"]]);
      assert.ok(boardRows > 0, `${label}: leaderboard rows to compare`);
      await receiptSideTablesInStep(pool, label);
      for (const itemTypes of [undefined, ["rig"], ["mobile"], ["sd_card"], ["rig", "mobile"]]) {
        const scope = `${label} ${JSON.stringify(itemTypes)}`;
        const page = await receiptsMatchEvents(a, `${scope} receipts`, { itemTypes, pool: {}, batchIds: [...raceBatches], limit: 100_000, offset: 0 });
        if (itemTypes?.length === 1) assert.ok(page.total > 0, `${scope}: receipts to compare`);
        await receiptsMatchEvents(a, `${scope} receipts (search)`, { itemTypes, pool: {}, text: "tt-r", limit: 100_000, offset: 0 });
      }
      console.log(`ok   ${label}: receipts and item summaries (${boardRows} leaderboard rows) equal the events`);
    }
  }

  // A note-only edit of a past handover leaves the totals rows and field usage alone, so a check-out of
  // another item counted in the same totals rows does not wait for it. The edit is paused just before its
  // last step (the receipt rows), still inside its transaction; before, it already held those rows there.
  const pausePool = createPool(process.env.DATABASE_URL!);
  let armed = false;
  let paused!: () => void;
  const reached = new Promise<void>((r) => (paused = r));
  let unpause!: () => void;
  const gate = new Promise<void>((r) => (unpause = r));
  const connect = pausePool.connect.bind(pausePool) as () => Promise<import("pg").PoolClient>;
  (pausePool as unknown as { connect: () => Promise<import("pg").PoolClient> }).connect = async () => {
    const client = await connect();
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = async (...args: unknown[]) => {
      if (armed && typeof args[0] === "string" && args[0].includes("hashtext(b) & 63")) {
        armed = false;
        paused();
        await gate;
      }
      return query(...args);
    };
    return client;
  };
  const c = new PostgresBackend(pausePool);
  try {
    const handItems = Array.from({ length: 20 }, (_, k) => `TT-H${k}`);
    await a.append("items", [...handItems, "TT-H99"].map((id) => item(id, "rig")));
    const hand = handItems.map((id, k) => ev(`TT-H-E${k}`, id, { batch_id: "TT-HB", occurred_at: at(30), note: "old note" }));
    await a.append("events", hand);
    await a.fo.rebuild({ force: true });
    const foBefore = await pool.query("select count(*)::int as n from fo_checkouts where item_id like 'TT-H%'");
    armed = true;
    const edit = c.upsert("events", hand.map((e) => ({ ...e, note: "new note" })));
    await Promise.race([reached, edit.then(() => { throw new Error("the note edit never reached its receipt step"); })]);
    // Same hour, people, hubs and type as the handover: the same hourly, per-day and all-time totals rows.
    const checkout = a.append("events", [ev("TT-H-X", "TT-H99", { batch_id: "TT-HX", occurred_at: at(31) })]);
    const waited = await Promise.race([
      checkout.then(() => false),
      new Promise<boolean>((r) => setTimeout(() => r(true), 5000)),
    ]);
    unpause();
    await edit;
    await checkout;
    assert.equal(waited, false, "a check-out waited for a note-only edit of another handover");
    console.log("ok   a check-out does not wait for a note-only edit of a past handover");
    const notes = await pool.query("select distinct note from events where batch_id = 'TT-HB'");
    assert.deepEqual(notes.rows.map((r) => r.note), ["new note"], "the note edit was saved");
    const foAfter = await pool.query("select count(*)::int as n from fo_checkouts where item_id like 'TT-H%'");
    assert.equal(foAfter.rows[0].n, foBefore.rows[0].n + 1, "field usage rows: the handover's kept, the check-out's added");
    await foMatchesEvents(pool, "note-only edit, field usage", "TT-");
    await same("note-only edit and a check-out at the same time");
    // An edit of the same handover that does change who it went to still moves its totals and field usage.
    await a.upsert("events", hand.map((e) => ({ ...e, note: "new note", to_id: "TT-P2", to_person: "Ravi" })));
    await foMatchesEvents(pool, "handover edited to another person, field usage", "TT-");
    await same("handover edited to another person");
  } finally {
    unpause();
    await pausePool.end();
  }

  // New events take their items' locks right after their insert (write), not before: the insert of a big
  // handover takes seconds (cold, at 5 lakh events a day), and with the lock first a small check-out of one of
  // the same items waited ~4–8 s for it instead of ~0.6 s (scripts/LOAD-TEST.md). Here the handover's insert is
  // held open by another transaction's uncommitted row with the same event id (the unique key makes the insert
  // wait for it). While it waits, the handover must hold no per-item lock yet, and a check-out of the same item
  // must go through. A timer rolls the blocking row back, so a regression fails the test instead of hanging it.
  // The same holds for an upsert whose events are all new (imports, re-saves), and for the new rows of an
  // upsert that also edits a stored event (inserted before it locks all its items in one call, see write).
  /**
   * Runs `save` while its insert waits for another transaction's uncommitted event `blockedId`. `during` is
   * called with the number of per-item locks the save holds at that moment; then the blocking row is rolled back.
   */
  async function whileInsertHeld(blockedId: string, blockedItem: string, save: () => Promise<void>, during: (itemLocks: number) => Promise<void>) {
    const blocker = await pool.connect();
    let rolledBack: Promise<unknown> | null = null;
    const rollBack = () => (rolledBack ??= blocker.query("rollback"));
    let timer: NodeJS.Timeout | undefined;
    try {
      await blocker.query("begin");
      await blocker.query("insert into events (event_id, item_id) values ($1, $2)", [blockedId, blockedItem]);
      const blockerPid: number = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
      const saving = save();
      saving.catch(() => {}); // awaited below; a failure there is reported then
      timer = setTimeout(() => void rollBack(), 15_000);
      // The save's connection, once it waits for the blocking row.
      let pid = 0;
      for (let t = 0; !pid; t++) {
        assert.ok(t < 400, "the save's insert never waited for the blocking row");
        const r = await pool.query<{ pid: number; query: string }>(
          "select pid, query from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
          [blockerPid],
        );
        if (r.rows.length) {
          assert.match(r.rows[0].query, /^insert into "events"/, "the save waits in its insert");
          pid = r.rows[0].pid;
        } else await new Promise((res) => setTimeout(res, 25));
      }
      const itemLocks = await pool.query<{ n: number }>(
        "select count(*)::int as n from pg_locks where pid = $1 and locktype = 'advisory' and classid = $2 and objsubid = 2",
        [pid, FO_LOCK_CLASS],
      );
      try {
        await during(itemLocks.rows[0].n);
      } finally {
        await rollBack();
        clearTimeout(timer);
        await saving;
      }
    } finally {
      clearTimeout(timer);
      await rollBack().catch(() => {});
      blocker.release();
    }
  }

  /** A check-out of `itemId` saved now: true when it took over 5 s (it waited for the held insert). */
  async function checkOutWaits(eventId: string, itemId: string): Promise<{ waited: boolean; done: Promise<void> }> {
    const small = a.append("events", [ev(eventId, itemId, { batch_id: `TT-S-${eventId}`, occurred_at: at(11) })]);
    small.catch(() => {});
    const waited = await Promise.race([small.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 5000))]);
    return { waited, done: small };
  }

  for (const how of ["append", "upsert"] as const) {
    const p = how === "append" ? "TT-L" : "TT-U";
    await a.append("items", [`${p}1`, `${p}2`].map((id) => item(id, "rig")));
    let locks = -1;
    let small: { waited: boolean; done: Promise<void> } | null = null;
    await whileInsertHeld(
      `${p}-E0`,
      `${p}1`,
      () => a[how]("events", [ev(`${p}-E0`, `${p}1`, { batch_id: `${p}B` }), ev(`${p}-E1`, `${p}2`, { batch_id: `${p}B` })]),
      async (n) => {
        locks = n;
        // A check-out of one of the handover's items, while its insert is still held.
        small = await checkOutWaits(`${p}-E2`, `${p}1`);
      },
    );
    await small!.done;
    assert.equal(locks, 0, `a new handover (${how}) took its items' locks before its insert`);
    assert.equal(small!.waited, false, `a check-out waited for the insert of another handover (${how}) of the same item`);
    const stored = await pool.query("select event_id from events where event_id like $1 order by event_id", [`${p}-E%`]);
    assert.deepEqual(stored.rows.map((r) => r.event_id), [`${p}-E0`, `${p}-E1`, `${p}-E2`], `all three events saved (${how})`);
    console.log(`ok   a check-out does not wait for the insert of another handover (${how}) of the same item`);
    await foMatchesEvents(pool, `check-out during another handover's insert (${how}), field usage`, "TT-");
    await same(`check-out during another handover's insert (${how})`);
  }

  // An upsert that also edits a stored event (here: moves it to another person), e.g. a receipt edit that adds
  // rows to a big handover, inserts its new rows first, before any item lock, and only then locks all its items
  // (stored and new, one call) and counts and updates the stored rows. So while the new rows' insert is held, it
  // holds no item lock, and check-outs of its items (the edited one's and the new one's) go through.
  {
    await a.append("items", ["TT-M1", "TT-M2"].map((id) => item(id, "rig")));
    await a.append("events", [ev("TT-M-E0", "TT-M1", { batch_id: "TT-MB" })]);
    let locks = -1;
    const smalls: { waited: boolean; done: Promise<void> }[] = [];
    await whileInsertHeld(
      "TT-M-E1",
      "TT-M2",
      () => a.upsert("events", [
        ev("TT-M-E0", "TT-M1", { batch_id: "TT-MB", to_id: "TT-P2", to_person: "Ravi" }),
        ev("TT-M-E1", "TT-M2", { batch_id: "TT-MB" }),
      ]),
      async (n) => {
        locks = n;
        smalls.push(await checkOutWaits("TT-M-E2", "TT-M1"), await checkOutWaits("TT-M-E3", "TT-M2"));
      },
    );
    for (const s of smalls) await s.done;
    assert.equal(locks, 0, "an upsert editing a stored event took its items' locks before inserting its new rows");
    assert.deepEqual(smalls.map((s) => s.waited), [false, false], "a check-out waited for the insert of a mixed upsert's new rows");
    const row = await pool.query("select event_id, to_id from events where event_id like 'TT-M-E%' order by event_id");
    assert.deepEqual(
      row.rows.map((r) => [r.event_id, r.to_id]),
      [["TT-M-E0", "TT-P2"], ["TT-M-E1", "TT-P1"], ["TT-M-E2", "TT-P1"], ["TT-M-E3", "TT-P1"]],
      "the edit, the new row and both check-outs are stored",
    );
    console.log("ok   an upsert that edits a stored event and adds new ones inserts the new ones before its item locks");
    await foMatchesEvents(pool, "upsert of a stored and a new event, field usage", "TT-");
    await summariesMatchEvents(a, pool, "upsert of a stored and a new event", "TT-", [["TT-P1"], ["TT-P2"]]);
    await same("upsert of a stored and a new event");
  }

  // The same mixed upsert, while another save stores one of its "new" events first: its insert of the new rows
  // replaces that row, whose counts it never took away, so it must run again as an edit.
  {
    await a.append("items", ["TT-Y1", "TT-Y2", "TT-Y3"].map((id) => item(id, "rig")));
    await a.append("events", [ev("TT-Y-E0", "TT-Y1", { batch_id: "TT-YB" })]);
    await whileInsertHeld(
      "TT-Y-E9",
      "TT-Y2",
      () => a.upsert("events", [
        ev("TT-Y-E0", "TT-Y1", { batch_id: "TT-YB", to_id: "TT-P2", to_person: "Ravi" }),
        ev("TT-Y-E9", "TT-Y2", { batch_id: "TT-YB" }),
        ev("TT-Y-E1", "TT-Y3", { batch_id: "TT-YB", to_id: "TT-P2", to_person: "Ravi" }),
      ]),
      async () => {
        const other = a.append("events", [ev("TT-Y-E1", "TT-Y3", { batch_id: "TT-YO" })]);
        other.catch(() => {});
        const done = await Promise.race([other.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
        assert.ok(done, "the other save of the same event waited for the mixed upsert's held insert");
        await other;
      },
    );
    const row = await pool.query("select event_id, batch_id, to_id from events where event_id in ('TT-Y-E0', 'TT-Y-E1') order by event_id");
    assert.deepEqual(
      row.rows,
      [{ event_id: "TT-Y-E0", batch_id: "TT-YB", to_id: "TT-P2" }, { event_id: "TT-Y-E1", batch_id: "TT-YB", to_id: "TT-P2" }],
      "the mixed upsert's values are stored",
    );
    console.log("ok   a mixed upsert whose new event another save stored meanwhile is run again as an edit");
    await foMatchesEvents(pool, "mixed upsert racing an append of the same event, field usage", "TT-");
    await summariesMatchEvents(a, pool, "mixed upsert racing an append of the same event", "TT-", [["TT-P1"], ["TT-P2"]]);
    const page = await receiptsMatchEvents(a, "mixed upsert racing an append of the same event, receipts", {
      pool: {}, batchIds: ["TT-YB", "TT-YO"], limit: 100, offset: 0,
    });
    assert.deepEqual(page.rows.map((r) => r.head.batch_id), ["TT-YB"], "the raced event's old batch is gone from the receipts");
    await same("mixed upsert racing an append of the same event");
  }

  // An upsert of events none of which were stored when it read them, while another save stores one of them
  // first: its insert then replaces that row, whose counts it never took away. It must notice and run again as
  // an edit (with its item locks taken before the insert, this case used to end in a deadlock and a rerun).
  // The upsert's insert waits on its first row (held by the blocking transaction) while the append of its
  // second event commits.
  {
    await a.append("items", ["TT-X1", "TT-X2"].map((id) => item(id, "rig")));
    await whileInsertHeld(
      "TT-X-E9",
      "TT-X1",
      () => a.upsert("events", [
        ev("TT-X-E9", "TT-X1", { batch_id: "TT-XB" }),
        ev("TT-X-E0", "TT-X2", { batch_id: "TT-XB", to_id: "TT-P2", to_person: "Ravi" }),
      ]),
      async () => {
        const other = a.append("events", [ev("TT-X-E0", "TT-X2", { batch_id: "TT-XO" })]);
        other.catch(() => {});
        const done = await Promise.race([other.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
        assert.ok(done, "the other save of the same event waited for the upsert's held insert");
        await other;
      },
    );
    const row = await pool.query("select batch_id, to_id from events where event_id = 'TT-X-E0'");
    assert.deepEqual(row.rows[0], { batch_id: "TT-XB", to_id: "TT-P2" }, "the upsert's values are stored");
    console.log("ok   an upsert of a new event another save stored meanwhile is run again as an edit");
    await foMatchesEvents(pool, "upsert racing an append of the same event, field usage", "TT-");
    await summariesMatchEvents(a, pool, "upsert racing an append of the same event", "TT-", [["TT-P1"], ["TT-P2"]]);
    const page = await receiptsMatchEvents(a, "upsert racing an append of the same event, receipts", {
      pool: {}, batchIds: ["TT-XB", "TT-XO"], limit: 100, offset: 0,
    });
    assert.deepEqual(page.rows.map((r) => r.head.batch_id), ["TT-XB"], "the raced event's old batch is gone from the receipts");
    await same("upsert racing an append of the same event");
  }

  // The same handover saved twice at the same moment (a double submit, or a retry racing its first try): both
  // saves carry the same event ids and values. The first save's insert is held on its second event (by a
  // blocking row) after storing its first; the second save, from the other "server process", then waits for
  // that first event. Once the first save commits, the second must find its events stored and add nothing:
  // no unique-key error, and every event counted once in the totals, receipts, field usage and summaries.
  {
    await a.append("items", ["TT-D1", "TT-D2"].map((id) => item(id, "rig")));
    const handover = [
      ev("TT-D-E1", "TT-D1", { batch_id: "TT-DB", occurred_at: at(20) }),
      ev("TT-D-E2", "TT-D2", { batch_id: "TT-DB", occurred_at: at(20) }),
    ];
    let second: Promise<void> | null = null;
    await whileInsertHeld("TT-D-E2", "TT-D2", () => a.append("events", handover), async () => {
      second = b.append("events", handover.map((r) => ({ ...r })));
      second.catch(() => {});
      // The second save waits for the first's stored (uncommitted) event.
      for (let t = 0; ; t++) {
        assert.ok(t < 400, "the second save never waited for the first save's event");
        const r = await pool.query(
          "select 1 from pg_stat_activity w join pg_stat_activity f on f.pid = any(pg_blocking_pids(w.pid)) " +
            "where w.query like 'insert into \"events\"%' and f.query like 'insert into \"events\"%'",
        );
        if (r.rows.length) break;
        await new Promise((res) => setTimeout(res, 25));
      }
    });
    await second;
    const stored = await pool.query("select count(*)::int as n from events where batch_id = 'TT-DB'");
    assert.equal(stored.rows[0].n, 2, "the handover saved twice at once is stored once");
    console.log("ok   the same handover saved twice at the same moment is stored once, without an error");
    // Saved again after it was stored (a retry after a first try that did commit): nothing changes.
    await a.append("events", handover);
    await foMatchesEvents(pool, "a handover saved twice, field usage", "TT-");
    await summariesMatchEvents(a, pool, "a handover saved twice", "TT-", [["TT-P1"]]);
    await receiptsMatchEvents(a, "a handover saved twice, receipts", { pool: {}, batchIds: ["TT-DB"], limit: 100, offset: 0 });
    await same("a handover saved twice at once, and once more after");

    // A different event under a stored event's id: refused with a clear error, and nothing of that save stored.
    await assert.rejects(
      () => a.append("events", [
        ev("TT-D-E3", "TT-D1", { batch_id: "TT-DB2", occurred_at: at(25) }),
        ev("TT-D-E1", "TT-D2", { batch_id: "TT-DB2", occurred_at: at(25) }),
      ]),
      (err: unknown) => err instanceof EventIdTaken && /TT-D-E1 is already used by a different event\. Nothing was saved/.test(err.message),
    );
    const none = await pool.query("select count(*)::int as n from events where event_id = 'TT-D-E3' or batch_id = 'TT-DB2'");
    assert.equal(none.rows[0].n, 0, "nothing of a save reusing another event's id is stored");
    console.log("ok   an append reusing a stored event's id for a different event is refused whole");
    await same("an append reusing a stored event's id");
  }
} finally {
  await cleanup();
  await same("cleaned up", [HOUR, PREV]);
  await pool.end();
}
console.log("test-event-totals: all passed");
