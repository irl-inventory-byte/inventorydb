// Load-test helper (see scripts/LOAD-TEST.md): makes handover saves in a loop against DATABASE_URL (a scratch
// database, never the real one) and logs how long each took, one JSON line per save, to the file given as the
// first argument. Alternates new check-outs of 1–5 items (events appended, then the items written: the same two
// transactions as a handover) with note edits of a past handover's whole batch (as the receipts page does).
// Runs until the file given as the second argument exists. New rows use ids starting with LTS-.
// Options (environment): MODE=small makes only the new check-outs of 1–5 items; MODE=big makes big handovers
// instead: a new check-out of BIG items (default 200), then an edit of that handover that gives it to another FO
// (a counted column, so it recounts totals and field usage like a receipt edit); MODE=big-new makes only the big
// check-outs. ITEMS (default 500) items are
// picked; with ITEMS_SEED set the pick is the same for every process given that seed, so big and small saves can
// share items.
import { appendFileSync, existsSync } from "node:fs";
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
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
try {
  editMaxDays = readEnvNumber("EDIT_MAX_DAYS", process.env.EDIT_MAX_DAYS, 60, { min: 1, what: "number of days" });
  itemCount = readEnvNumber("ITEMS", process.env.ITEMS, 500, { min: 1, whole: true, what: "number of items" });
  bigSize = readEnvNumber("BIG", process.env.BIG, 200, { min: 1, whole: true, what: "number of items" });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const pool = createPool(url);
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

/** Each returns the events saved and how long the save itself took (ms), not counting picking what to save. */
let lastBig: Row[] = [];
async function newHandover(size = 1 + Math.floor(Math.random() * 5)): Promise<[number, number]> {
  const batch = `LTS-B-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const chosen = [...new Set(Array.from({ length: size }, () => pick(items)))];
  const fo = pick(fos);
  const at = nowIst();
  const events: Row[] = chosen.map((it, i) => ({
    event_id: `${batch}-${i}`, batch_id: batch, item_id: it.item_id, action: "check_out", from_person: "Hub",
    to_person: fo.to_person, hub: it.current_hub, status_after: "with_fo", occurred_at: at, recorded_at: at,
    recorded_by: "loadtest@example.com", note: "", from_id: "", to_id: fo.to_id, from_hub: it.current_hub,
  }));
  const started = performance.now();
  await db.append("events", events);
  await db.upsert("items", chosen.map((it, i) => ({ ...it, status: "with_fo", current_holder: fo.to_id, last_event_id: events[i].event_id, updated_at: at })));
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
    mode === "small" ? "new" : mode === "big-new" ? "big-new" : mode === "big" ? (i % 2 ? "big-edit" : "big-new") : i % 2 ? "edit" : "new";
  const started = performance.now();
  let n = 0;
  let ms = 0;
  let error = "";
  try {
    [n, ms] =
      kind === "new" ? await newHandover()
      : kind === "edit" ? await editOld()
      : kind === "big-new" ? await newHandover(bigSize)
      : await editBig();
  } catch (err) {
    error = String(err instanceof Error ? err.message : err);
    ms = performance.now() - started;
  }
  ms = Math.round(ms);
  appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), kind, n, ms, error })}\n`);
  await sleep(250);
}
await pool.end();
