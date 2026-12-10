// Load-test helper (see scripts/LOAD-TEST.md): makes handover saves in a loop against DATABASE_URL (a scratch
// database, never the real one) and logs how long each took, one JSON line per save, to the file given as the
// first argument. Alternates new check-outs of 1–5 items (events appended, then the items written: the same two
// transactions as a handover) with note edits of a past handover's whole batch (as the receipts page does).
// Runs until the file given as the second argument exists. New rows use ids starting with LTS-.
// Options (environment): MODE=small makes only the new check-outs of 1–5 items; MODE=big makes big handovers
// instead: a new check-out of BIG items (default 200), then an edit of that handover that gives it to another FO
// (a counted column, so it recounts totals and field usage like a receipt edit); MODE=big-new makes only the big
// check-outs; MODE=big-mixed makes a big check-out, then a receipt edit of it that also adds ADD (default 150)
// new check-out rows of other picked items to the same handover (one upsert: stored rows edited, new rows added),
// changing MIXED_EDIT (default recorded_by; note = a note-only edit) on the stored rows. Its line also has `insert`
// (ms inserting the new rows before any item lock), `wait` (ms asking for the item locks) and `held` (ms from
// getting them to the commit). ITEMS (default 500) items are
// picked; FOLLOW=<file> (a path shared by all the loops) makes the big loops write the items of the big save they are
// making to that file, and the small loops check out items from it while it exists, so small saves hit the items of
// whatever big save is running even when ITEMS is large (fresh, uncached items for the big saves); with ITEMS_SEED set the pick is the same for every process given that seed, so big and small saves can
// share items. Every line also has `st`: ms the save's transactions spent per kind of statement (foGone, foCompute,
// foZero: field usage's delete of the changed check-outs, their recompute, the zero-use day rows delete; spans,
// summaries, receipts, totals, insert, other), to see which part grows over a long run.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
import { FO_LOCK_CLASS } from "../src/lib/store/fo-checkouts";
import type { Row } from "../src/lib/schema";
import { readEnvNumber } from "../src/lib/env-number";

const [out, stopFile] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!out || !stopFile || !/\/lt[^/]*$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m tsx scripts/load-test-saves.mts <out.jsonl> <stop-file>");
  process.exit(1);
}
// How far back edited handovers can be (days, default 60). Read up front so a typo stops the run before any save.
// ITEMS and BIG (see the options above) the same way.
let editMaxDays: number;
let itemCount: number;
let bigSize: number;
let addSize: number;
try {
  editMaxDays = readEnvNumber("EDIT_MAX_DAYS", process.env.EDIT_MAX_DAYS, 60, { min: 1, what: "number of days" });
  itemCount = readEnvNumber("ITEMS", process.env.ITEMS, 500, { min: 1, whole: true, what: "number of items" });
  bigSize = readEnvNumber("BIG", process.env.BIG, 200, { min: 1, whole: true, what: "number of items" });
  addSize = readEnvNumber("ADD", process.env.ADD, 150, { min: 1, whole: true, what: "number of rows" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const mixedEdit = process.env.MIXED_EDIT || "recorded_by";
if (!["recorded_by", "note"].includes(mixedEdit)) {
  console.error(`MIXED_EDIT=${JSON.stringify(mixedEdit)} must be recorded_by or note`);
  process.exit(1);
}
const pool = createPool(url);
// Moments (performance.now()) in the save being timed, from its transaction's own statements: the insert of its new
// event rows, the first per-item lock request (not the per-event locks taken before it) and its grant, and the
// commit. Set to {} to record one save.
let marks: Record<string, number> | null = null;
// ms per kind of statement (see `kind` below) in the save being timed; null between saves.
let stmts: Record<string, number> | null = null;
/** The kind of statement a save's transaction ran, for `st`. Checked in this order: the field usage SQL names several tables. */
function kindOf(sql: string): string {
  if (sql.startsWith('insert into "events"')) return "insert";
  if (sql.includes("with gone as")) return "foGone";
  if (sql.includes("with ins as")) return "foCompute";
  if (/^delete from fo_use_days\b/.test(sql)) return "foZero";
  if (sql.includes("fo_use_spans")) return "spans";
  if (/item_latest|item_person_latest|rig_board/.test(sql)) return "summaries";
  if (sql.includes("receipt_")) return "receipts";
  if (sql.includes("event_totals")) return "totals";
  return "other";
}
// Only promise-style connects (the backend's transactions) are wrapped; pool.query connects with a callback.
const connect = pool.connect.bind(pool) as (...a: unknown[]) => Promise<import("pg").PoolClient> | void;
pool.connect = ((...cb: unknown[]) => (cb.length ? connect(...cb) : timed())) as typeof pool.connect;
async function timed() {
  const client = (await connect())!;
  const tagged = client as typeof client & { ltTimed?: boolean };
  if (!tagged.ltTimed) {
    tagged.ltTimed = true;
    const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    client.query = (async (...args: unknown[]) => {
      const sql = typeof args[0] === "string" ? args[0] : "";
      const step =
        sql.startsWith('insert into "events"') ? "insert" : sql.includes(`pg_advisory_xact_lock(${FO_LOCK_CLASS}, `) ? "lock" : sql === "commit" ? "commit" : "";
      const at = performance.now();
      const out = await query(...args);
      if (marks && step && !(`${step}Start` in marks)) Object.assign(marks, { [`${step}Start`]: at, [`${step}End`]: performance.now() });
      if (stmts && sql) {
        const k = kindOf(sql);
        stmts[k] = (stmts[k] ?? 0) + performance.now() - at;
      }
      return out;
    }) as typeof client.query;
  }
  return client;
}
const db = new PostgresBackend(pool);
const IST = 5.5 * 3600_000;
const nowIst = () => `${new Date(Date.now() + IST).toISOString().slice(0, 19)}+05:30`;
const text = (r: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => k !== "_seq").map(([k, v]) => [k, v == null ? "" : String(v)]));
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mode = process.env.MODE || "mixed";
const seed = process.env.ITEMS_SEED;
const items = (
  await pool.query(
    `select * from items order by ${seed ? "md5(item_id || $2)" : "random()"} limit $1`,
    seed ? [itemCount, seed] : [itemCount],
  )
).rows.map(text);
const fos = (await pool.query("select name as to_person, person_id as to_id from people where role = 'fo' and active = 'true'"))
  .rows as { to_person: string; to_id: string }[];

const followFile = process.env.FOLLOW;
/** Shares the items of the big save about to start (none: it ended) with the small loops (FOLLOW). */
function follow(chosen: Row[]) {
  if (!followFile) return;
  if (chosen.length) writeFileSync(followFile, JSON.stringify(chosen.map((it) => it.item_id)));
  else rmSync(followFile, { force: true });
}
/** The picked items a big save is saving right now (FOLLOW), if any. */
function following(): Row[] | null {
  if (!followFile) return null;
  try {
    const ids = new Set(JSON.parse(readFileSync(followFile, "utf8")) as string[]);
    const busy = items.filter((it) => ids.has(it.item_id));
    return busy.length ? busy : null;
  } catch {
    return null;
  }
}

/** Each returns the events saved and how long the save itself took (ms), not counting picking what to save. */
let lastBig: Row[] = [];
async function newHandover(size = 1 + Math.floor(Math.random() * 5)): Promise<[number, number]> {
  const batch = `LTS-B-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const from = size > 5 ? items : following() ?? items;
  const chosen = [...new Set(Array.from({ length: size }, () => pick(from)))];
  const fo = pick(fos);
  const at = nowIst();
  const events: Row[] = chosen.map((it, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: it.item_id, action: "check_out", from_person: "Hub",
    to_person: fo.to_person, hub: it.current_hub, status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "loadtest@example.com", note: "", from_id: "", to_id: fo.to_id, from_hub: it.current_hub,
  }));
  if (size > 5) follow(chosen);
  const started = performance.now();
  try {
    await db.append("events", events);
    await db.upsert("items", chosen.map((it, i) => ({ ...it, status: "with_fo", current_holder: fo.to_id, last_event_id: events[i].event_id, updated_at: at })));
  } finally {
    if (size > 5) follow([]);
  }
  if (size > 5) lastBig = events;
  return [events.length, performance.now() - started];
}

/** The last big handover given to another FO (as a receipt edit does): every event's FO changes. */
async function editBig(): Promise<[number, number]> {
  if (!lastBig.length) return [0, 0];
  const fo = pick(fos.filter((f) => f.to_id !== lastBig[0].to_id));
  const events = lastBig.map((e) => ({ ...e, to_person: fo.to_person, to_id: fo.to_id }));
  const started = performance.now();
  await db.upsert("events", events);
  lastBig = events;
  return [events.length, performance.now() - started];
}

/** The last big handover edited as a receipt edit that adds rows: its stored rows changed, ADD new rows added. */
async function mixedBig(): Promise<[number, number, Record<string, number>]> {
  if (!lastBig.length) return [0, 0, {}];
  const have = new Set(lastBig.map((e) => e.item_id));
  const others = items.filter((it) => !have.has(it.item_id));
  const at = nowIst();
  const stamp = Date.now();
  const edited = lastBig.map((e) =>
    mixedEdit === "note" ? { ...e, note: `load test receipt edit ${stamp}` } : { ...e, recorded_by: `loadtest+${stamp}@example.com` },
  );
  const added: Row[] = Array.from({ length: addSize }, (_, i) => {
    const it = others.length ? others[i % others.length] : pick(items);
    return {
      ...lastBig[0], event_id: `${lastBig[0].batch_id}-add-${stamp}-${i}`, item_id: it.item_id, hub: it.current_hub,
      from_hub: it.current_hub, occurred_at: at, recorded_at: at, note: "",
    };
  });
  follow([...items.filter((it) => have.has(it.item_id)), ...added.map((a) => items.find((it) => it.item_id === a.item_id)!)]);
  marks = {};
  const started = performance.now();
  await db.upsert("events", [...edited, ...added]).finally(() => follow([]));
  const done = performance.now();
  const m = marks;
  marks = null;
  lastBig = [];
  const span = (a: string, b: string) => (a in m && b in m ? Math.round(m[b] - m[a]) : -1);
  return [edited.length + added.length, done - started, { insert: span("insertStart", "insertEnd"), wait: span("lockStart", "lockEnd"), held: span("lockEnd", "commitEnd") }];
}

async function editOld(): Promise<[number, number]> {
  // A handover from a random moment 1 to 60 days ago (EDIT_MAX_DAYS overrides 60). An edit recomputes field
  // usage for its items from the handover's time on, so the cost grows with how old it is.
  const days = 1 + Math.random() * (editMaxDays - 1);
  const at = `${new Date(Date.now() + IST - days * 86_400_000).toISOString().slice(0, 19)}+05:30`;
  const b = await pool.query<{ batch_id: string }>(
    "select batch_id from events where occurred_at >= $1 and batch_id <> '' order by occurred_at limit 1",
    [at],
  );
  if (!b.rows[0]) return [0, 0];
  const events = (await pool.query("select * from events where batch_id = $1", [b.rows[0].batch_id])).rows.map(text);
  const started = performance.now();
  await db.upsert("events", events.map((e) => ({ ...e, note: `load test edit ${Date.now()}` })));
  return [events.length, performance.now() - started];
}

for (let i = 0; !existsSync(stopFile); i++) {
  const kind =
    mode === "small" ? "new"
    : mode === "big-new" ? "big-new"
    : mode === "big" ? (i % 2 ? "big-edit" : "big-new")
    : mode === "big-mixed" ? (i % 2 ? "big-mixed" : "big-new")
    : i % 2 ? "edit" : "new";
  const started = performance.now();
  let n = 0;
  let ms = 0;
  let error = "";
  let steps: Record<string, number> = {};
  stmts = {};
  try {
    [n, ms] =
      kind === "new" ? await newHandover()
      : kind === "edit" ? await editOld()
      : kind === "big-new" ? await newHandover(bigSize)
      : kind === "big-mixed" ? await mixedBig().then(([a, b, c]) => ((steps = c), [a, b] as [number, number]))
      : await editBig();
  } catch (err) {
    error = String(err instanceof Error ? err.message : err);
    ms = performance.now() - started;
    marks = null;
  }
  ms = Math.round(ms);
  const st = Object.fromEntries(Object.entries(stmts).map(([k, v]) => [k, Math.round(v)]));
  stmts = null;
  appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), kind, n, ms, error, ...steps, st })}\n`);
  await sleep(250);
}
await pool.end();
