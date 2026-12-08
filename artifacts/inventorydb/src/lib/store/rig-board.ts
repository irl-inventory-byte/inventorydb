import type { Pool, PoolClient } from "pg";
import { emptyCounts, fieldStep, fieldStepOf, qcStepOf, type FieldCounts, type FieldReplay, type FieldStep } from "../field-board";
import type { FieldBoardRow } from "./backend";

/**
 * The FO / IFO field leaderboard kept as running per-rig summaries (see field-board.ts for the rules), so the
 * rig dashboard does not replay every rig's whole history on each load.
 *
 * rig_board holds each rig's share of every person's numbers; rig_board_state where each rig's replay stands
 * (the last step's time key, who holds it, whose check-in waits for QC). A save whose steps all come after the
 * rig's last step (the usual case: things happen now) carries the replay on from there; anything else (a
 * back-dated step, an edited or deleted event or QC result, an item that became or stopped being a rig)
 * replays that rig's history again. Only items whose type is "rig" have numbers; the leaderboard is read for
 * the current rigs (fieldBoard).
 *
 * Every function runs inside the caller's write transaction. Rigs' state rows are locked (in item order)
 * before their numbers change, so two saves on one rig take turns.
 */

type Db = Pool | PoolClient;

/** A step's place in its rig's history: time (ms), events before QC results, then insertion order. */
interface Key {
  t: number;
  src: number;
  seq: number;
}
const later = (a: Key, b: Key) => a.t > b.t || (a.t === b.t && (a.src > b.src || (a.src === b.src && a.seq > b.seq)));

interface Step extends Key, FieldStep {
  item_id: string;
}
interface State extends Key, FieldReplay {}

const TIME_RE = "'^[0-9]{4}-[0-9]{2}-[0-9]{2}T'";

/**
 * Leaderboard steps of rigs: events matching `eventCond` (on events `e`) and QC results matching `qcCond`
 * (on qc_checks `q`); a null condition leaves that table out.
 */
async function readSteps(db: Db, eventCond: string | null, qcCond: string | null, params: unknown[]): Promise<Step[]> {
  const parts: string[] = [];
  if (eventCond) {
    parts.push(`select e.item_id, extract(epoch from e.occurred_at::timestamptz)::float8 * 1000 as t, 0 as src, e._seq as seq,
        e.action, e.status_after, e.to_id, e.from_id
      from events e join items i on i.item_id = e.item_id and i.item_type = 'rig'
      where (${eventCond}) and e.occurred_at ~ ${TIME_RE}
        and ((e.action = 'check_out' and e.status_after in ('with_fo', 'traveling', 'with_internal'))
          or (e.action = 'receive' and e.status_after = 'in_stock'))`);
  }
  if (qcCond) {
    parts.push(`select q.item_id, extract(epoch from q.recorded_at::timestamptz)::float8 * 1000 as t, 1 as src, q._seq as seq,
        'qc' as action, q.qc_status as status_after, '' as to_id, '' as from_id
      from qc_checks q join items i on i.item_id = q.item_id and i.item_type = 'rig'
      where (${qcCond}) and q.qc_status in ('pass', 'fail') and q.recorded_at ~ ${TIME_RE}`);
  }
  if (!parts.length) return [];
  const res = await db.query(parts.join(" union all "), params);
  const out: Step[] = [];
  for (const r of res.rows as Record<string, string>[]) {
    const s = r.action === "qc" ? qcStepOf(r.status_after) : fieldStepOf(r as unknown as Parameters<typeof fieldStepOf>[0]);
    if (s) out.push({ ...s, item_id: r.item_id, t: Number(r.t), src: Number(r.src), seq: Number(r.seq) });
  }
  return out;
}

const byKey = (a: Key, b: Key) => (later(a, b) ? 1 : later(b, a) ? -1 : 0);

function groupByItem(steps: Step[]): Map<string, Step[]> {
  const out = new Map<string, Step[]>();
  for (const s of steps) {
    const list = out.get(s.item_id);
    if (list) list.push(s);
    else out.set(s.item_id, [s]);
  }
  for (const list of out.values()) list.sort(byKey);
  return out;
}

/** Make sure these items have a state row and lock them (in item order); returns each one's state. */
async function lockStates(db: Db, itemIds: string[]): Promise<Map<string, State>> {
  const ids = [...new Set(itemIds)];
  // t is given here, not left to a column default: Publish's schema copy writes a -Infinity default unquoted and fails.
  await db.query(
    "insert into rig_board_state (item_id, t) select x, '-Infinity'::float8 from unnest($1::text[]) x order by 1 on conflict do nothing", [ids]);
  const res = await db.query(
    "select item_id, t, src, seq, out_with, waiting from rig_board_state where item_id = any($1) order by item_id for update",
    [ids],
  );
  const out = new Map<string, State>();
  for (const r of res.rows as Record<string, unknown>[]) {
    out.set(String(r.item_id), {
      t: Number(r.t),
      src: Number(r.src),
      seq: Number(r.seq),
      outWith: String(r.out_with),
      waiting: String(r.waiting),
    });
  }
  return out;
}

async function writeStates(db: Db, states: Map<string, State>) {
  if (!states.size) return;
  const ids = [...states.keys()];
  const s = ids.map((id) => states.get(id)!);
  await db.query(
    `update rig_board_state r set t = u.t, src = u.src, seq = u.seq, out_with = u.out_with, waiting = u.waiting
     from unnest($1::text[], $2::float8[], $3::int[], $4::bigint[], $5::text[], $6::text[]) as u(item_id, t, src, seq, out_with, waiting)
     where r.item_id = u.item_id`,
    [ids, s.map((x) => x.t), s.map((x) => x.src), s.map((x) => x.seq), s.map((x) => x.outWith), s.map((x) => x.waiting)],
  );
}

/** Add `counts` (keyed item \u0001 person) to rig_board. */
async function addCounts(db: Db, counts: Map<string, FieldCounts>) {
  if (!counts.size) return;
  const keys = [...counts.keys()].sort();
  const col = (f: keyof FieldCounts) => keys.map((k) => counts.get(k)![f]);
  await db.query(
    `insert into rig_board as b (item_id, person_id, checkouts, returned, qc_pass, qc_fail, awaiting)
     select * from unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::int[], $6::int[], $7::int[])
     on conflict (item_id, person_id) do update set
       checkouts = b.checkouts + excluded.checkouts, returned = b.returned + excluded.returned,
       qc_pass = b.qc_pass + excluded.qc_pass, qc_fail = b.qc_fail + excluded.qc_fail, awaiting = b.awaiting + excluded.awaiting`,
    [
      keys.map((k) => k.split("\u0001")[0]),
      keys.map((k) => k.split("\u0001")[1]),
      col("checkouts"),
      col("returned"),
      col("qcPass"),
      col("qcFail"),
      col("awaitingQc"),
    ],
  );
}

/** Replay `steps` (one rig's, in order) on from `state`, adding to `counts`. */
function replay(itemId: string, state: State, steps: Step[], counts: Map<string, FieldCounts>) {
  const get = (person: string) => {
    const k = `${itemId}\u0001${person}`;
    let c = counts.get(k);
    if (!c) counts.set(k, (c = emptyCounts()));
    return c;
  };
  for (const s of steps) {
    fieldStep(state, s, get);
    state.t = s.t;
    state.src = s.src;
    state.seq = s.seq;
  }
}

/** Work these items' numbers out again from their whole history (non-rigs end up with none). */
export async function recomputeBoard(db: Db, itemIds: string[]): Promise<void> {
  const ids = [...new Set(itemIds.filter(Boolean))];
  if (!ids.length) return;
  await lockStates(db, ids);
  // Only rigs have steps (readSteps joins the items too); reading just theirs keeps the planner from fetching
  // every event of the other items first (seconds for a big handover at 5 lakh events a day).
  const rigs = await db.query<{ item_id: string }>("select item_id from items where item_id = any($1) and item_type = 'rig'", [ids]);
  const rigIds = rigs.rows.map((r) => r.item_id);
  const steps = rigIds.length
    ? groupByItem(await readSteps(db, "e.item_id = any($1)", "q.item_id = any($1)", [rigIds]))
    : new Map<string, Step[]>();
  const counts = new Map<string, FieldCounts>();
  const states = new Map<string, State>();
  for (const id of ids) {
    const state: State = { t: -Infinity, src: -1, seq: -1, outWith: "", waiting: "" };
    replay(id, state, steps.get(id) ?? [], counts);
    states.set(id, state);
  }
  await db.query("delete from rig_board where item_id = any($1)", [ids]);
  await addCounts(db, counts);
  await writeStates(db, states);
}

/** New events / QC results were saved (in this transaction): carry their rigs' replays on. */
export async function boardAdded(db: Db, added: { eventIds?: string[]; qcIds?: string[] }): Promise<void> {
  const params: unknown[] = [];
  let eventCond: string | null = null;
  let qcCond: string | null = null;
  if (added.eventIds?.length) {
    params.push(added.eventIds);
    eventCond = `e.event_id = any($${params.length})`;
  }
  if (added.qcIds?.length) {
    params.push(added.qcIds);
    qcCond = `q.check_id = any($${params.length})`;
  }
  const steps = groupByItem(await readSteps(db, eventCond, qcCond, params));
  if (!steps.size) return;
  const states = await lockStates(db, [...steps.keys()]);
  const counts = new Map<string, FieldCounts>();
  const moved = new Map<string, State>();
  const redo: string[] = [];
  for (const [id, list] of steps) {
    const state = states.get(id)!;
    // A step at or before where the replay stands (back-dated): replay the rig's whole history instead.
    if (!later(list[0], state)) {
      redo.push(id);
      continue;
    }
    replay(id, state, list, counts);
    moved.set(id, state);
  }
  await addCounts(db, counts);
  await writeStates(db, moved);
  if (redo.length) await recomputeBoard(db, redo);
}

/** The leaderboard over these rigs, from their summaries. */
export async function readBoard(db: Db, rigIds: string[]): Promise<FieldBoardRow[]> {
  const res = await db.query(
    `select person_id, sum(checkouts)::int as checkouts, sum(returned)::int as returned, sum(qc_pass)::int as qc_pass,
       sum(qc_fail)::int as qc_fail, sum(awaiting)::int as awaiting
     from rig_board where item_id = any($1) and person_id <> ''
     group by person_id having sum(checkouts) > 0 or sum(returned) > 0`,
    [[...new Set(rigIds)]],
  );
  return res.rows.map((r: Record<string, unknown>) => ({
    person_id: String(r.person_id),
    checkouts: Number(r.checkouts),
    returned: Number(r.returned),
    qcPass: Number(r.qc_pass),
    qcFail: Number(r.qc_fail),
    awaitingQc: Math.max(0, Number(r.awaiting)),
  }));
}
