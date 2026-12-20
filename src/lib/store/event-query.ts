import type { Row } from "../schema";
import { eventTime, istDay, istHourOf } from "../time";
import type { CountDim, EventCount, EventFilter, EventPage, FoUseStats, LatestOptions, ReceiptPage, ReceiptQuery } from "./backend";

/**
 * In-memory versions of the PostgresBackend event reads, for backends without SQL (the test store,
 * Google Sheets, Supabase before the move). They must give the same answers as the SQL in postgres.ts.
 */

/** An item's type. Older rows without a type are SD cards. */
export const itemTypeOf = (item: Row) =>
  item.item_type === "rig" || item.item_type === "mobile" || item.item_type === "power_bank" ? item.item_type : "sd_card";

const LISTS = ["itemIds", "batchIds", "eventIds", "actions", "statuses", "itemTypes", "people", "alsoPeople", "fromIds", "toIds", "hubs", "anyHubs", "recordedBy"] as const;

/** Whether the query asks for anything at all (an empty list matches nothing). */
export function isEmptyQuery(q: EventFilter): boolean {
  return LISTS.some((k) => q[k] !== undefined && q[k]!.length === 0);
}

const timeOrNaN = (v: string | undefined) => (v === undefined ? NaN : Date.parse(v));

/** A test for one event row. `typeOfItem` gives an item's type (undefined: no such item). */
export function eventMatcher(f: EventFilter, typeOfItem?: (itemId: string) => string | undefined) {
  const set = (l?: readonly string[]) => (l ? new Set(l) : undefined);
  const items = set(f.itemIds);
  const batches = set(f.batchIds);
  const ids = set(f.eventIds);
  const actions = set(f.actions);
  const notActions = set(f.notActions);
  const statuses = set(f.statuses);
  const types = set(f.itemTypes);
  const people = set(f.people);
  const alsoPeople = set(f.alsoPeople);
  const fromIds = set(f.fromIds);
  const toIds = set(f.toIds);
  const hubs = set(f.hubs);
  const anyHubs = set(f.anyHubs);
  const recordedBy = set(f.recordedBy);
  const since = timeOrNaN(f.since);
  const until = timeOrNaN(f.until);
  return (r: Row): boolean => {
    if (items && !items.has(r.item_id)) return false;
    if (batches && !batches.has(r.batch_id)) return false;
    if (ids && !ids.has(r.event_id)) return false;
    if (actions && !actions.has(r.action)) return false;
    if (notActions && notActions.has(r.action)) return false;
    if (statuses && !statuses.has(r.status_after)) return false;
    if (people && !people.has(r.from_id) && !people.has(r.to_id)) return false;
    if (alsoPeople && !alsoPeople.has(r.from_id) && !alsoPeople.has(r.to_id)) return false;
    if (fromIds && !fromIds.has(r.from_id)) return false;
    if (toIds && !toIds.has(r.to_id)) return false;
    if (hubs && !hubs.has(r.hub)) return false;
    if (anyHubs && !anyHubs.has(r.hub) && !anyHubs.has(r.from_hub)) return false;
    if (recordedBy && !recordedBy.has((r.recorded_by ?? "").toLowerCase())) return false;
    if (f.since !== undefined || f.until !== undefined) {
      const t = eventTime(r as { occurred_at: string });
      if (f.since !== undefined && !(t >= since)) return false;
      if (f.until !== undefined && !(t < until)) return false;
    }
    if (types) {
      const t = typeOfItem?.(r.item_id);
      if (t === undefined || !types.has(t)) return false;
    }
    return true;
  };
}

/** The same filter as PostgresBackend.queryEvents, in memory. */
export function matchEvents(rows: Row[], q: EventPage, typeOfItem?: (itemId: string) => string | undefined): Row[] {
  if (isEmptyQuery(q)) return [];
  const test = eventMatcher(q, typeOfItem);
  let out = rows.filter(test);
  if (q.byTime || q.byRecorded) {
    const t = (r: Row) => {
      const v = q.byRecorded ? Date.parse(r.recorded_at) : eventTime(r as { occurred_at: string });
      return Number.isNaN(v) ? -Infinity : v;
    };
    out.sort((a, b) => (q.newestFirst ? t(b) - t(a) : t(a) - t(b)));
  } else if (q.newestFirst) out = out.reverse();
  if (q.offset || q.limit !== undefined) out = out.slice(q.offset ?? 0, q.limit === undefined ? undefined : (q.offset ?? 0) + q.limit);
  return out;
}

function dimValue(r: Row, dim: CountDim, typeOfItem?: (itemId: string) => string | undefined): string {
  if (dim === "day" || dim === "hour") {
    const t = eventTime(r as { occurred_at: string });
    if (Number.isNaN(t)) return "";
    return dim === "day" ? istDay(t) : String(istHourOf(t));
  }
  if (dim === "item_type") return typeOfItem?.(r.item_id) ?? "";
  return r[dim] ?? "";
}

/** The same counts as PostgresBackend.countEvents, in memory. */
export function countRows(
  rows: Row[],
  f: EventFilter,
  by: readonly CountDim[],
  typeOfItem?: (itemId: string) => string | undefined,
): EventCount[] {
  if (isEmptyQuery(f)) return [];
  const test = eventMatcher(f, typeOfItem);
  const groups = new Map<string, EventCount>();
  for (const r of rows) {
    if (!test(r)) continue;
    const values = by.map((d) => dimValue(r, d, typeOfItem));
    const key = values.join("\u0000");
    let g = groups.get(key);
    if (!g) {
      g = { n: 0 } as EventCount;
      by.forEach((d, i) => (g![d] = values[i]));
      groups.set(key, g);
    }
    g.n++;
  }
  return [...groups.values()];
}

/** The same rows as PostgresBackend.latestPerItem, in memory: one event per item. */
export function latestRows(
  rows: Row[],
  f: EventFilter,
  opts: LatestOptions,
  typeOfItem?: (itemId: string) => string | undefined,
): Row[] {
  if (isEmptyQuery(f) || (opts.itemIds && !opts.itemIds.length)) return [];
  const test = eventMatcher(opts.itemIds ? { ...f, itemIds: opts.itemIds } : f, typeOfItem);
  const best = new Map<string, { r: Row; t: number }>();
  for (const r of rows) {
    if (!test(r)) continue;
    const t = opts.by === "time" ? eventTime(r as { occurred_at: string }) : 0;
    if (opts.by === "time" && Number.isNaN(t)) continue;
    const prev = best.get(r.item_id);
    // Later rows win ties for "last", earlier rows for "first" (insertion order breaks ties).
    const better = !prev || (opts.first ? t < prev.t : t >= prev.t);
    if (opts.by === "seq" ? !prev || !opts.first : better) best.set(r.item_id, { r, t });
  }
  return [...best.values()].map((b) => b.r);
}

/**
 * The same numbers as PostgresBackend.foUse, in memory. `f` picks the FO check-outs counted. Each check-out
 * lasts until the item's next non-correction movement (the `next_at` the database keeps in fo_checkouts).
 */
export function foUseRows(
  rows: Row[],
  f: EventFilter,
  now: string,
  typeOfItem?: (itemId: string) => string | undefined,
): FoUseStats[] {
  if (isEmptyQuery(f)) return [];
  const test = eventMatcher({ ...f, actions: ["check_out"], statuses: ["with_fo"] }, typeOfItem);
  const byItem = new Map<string, Row[]>();
  for (const r of rows) {
    const list = byItem.get(r.item_id);
    if (list) list.push(r);
    else byItem.set(r.item_id, [r]);
  }
  const time = (r: Row) => {
    const t = eventTime(r as { occurred_at: string });
    return Number.isNaN(t) ? 0 : t;
  };
  const nowMs = Date.parse(now);
  const out: FoUseStats[] = [];
  for (const [itemId, list] of byItem) {
    if (!list.some(test)) continue;
    const history = list.slice().sort((a, b) => time(a) - time(b));
    let uses = 0;
    let ms = 0;
    const fos = new Set<string>();
    // One backward pass: the time of the next non-correction movement after each position (history is
    // sorted by time, so every later row is at or after this one). No per-check-out suffix copies.
    let nextAt = nowMs;
    for (let idx = history.length - 1; idx >= 0; idx--) {
      const e = history[idx];
      if (test(e)) {
        uses++;
        fos.add(e.to_id || e.to_person);
        ms += Math.max(0, nextAt - time(e));
      }
      if (e.action !== "correct") nextAt = time(e);
    }
    out.push({ item_id: itemId, uses, ms, fos: fos.size });
  }
  return out;
}

export const RECEIPT_GROUP_COLS = ["action", "from_hub", "hub", "from_id", "to_id", "from_person", "to_person"] as const;

/** The same receipts as PostgresBackend.receipts, in memory. */
export function receiptRows(rows: Row[], q: ReceiptQuery, typeOfItem?: (itemId: string) => string | undefined): ReceiptPage {
  const types = q.itemTypes ? new Set(q.itemTypes) : undefined;
  const byBatch = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.batch_id) continue;
    if (types) {
      const t = typeOfItem?.(r.item_id);
      if (t === undefined || !types.has(t)) continue;
    }
    const list = byBatch.get(r.batch_id);
    if (list) list.push(r);
    else byBatch.set(r.batch_id, [r]);
  }
  const set = (l?: readonly string[]) => (l ? new Set(l) : undefined);
  const inPool = (b: string) => (!q.pool.batchIds || q.pool.batchIds.includes(b)) && !q.pool.notBatchIds?.includes(b);
  const [actions, hubs, people, names, ids, notIds] = [q.actions, q.anyHubs, q.people, q.names, q.batchIds, q.notBatchIds].map(set);
  const since = timeOrNaN(q.since);
  const until = timeOrNaN(q.until);
  const has = (v: string | undefined, text: string) => (v ?? "").toLowerCase().includes(text);
  const matches = (b: string, list: Row[]) => {
    const h = list[0];
    if (actions && !actions.has(h.action)) return false;
    if (hubs && !hubs.has(h.hub) && !hubs.has(h.from_hub)) return false;
    if (people && !people.has(h.from_id) && !people.has(h.to_id)) return false;
    if (names && !names.has((h.from_person ?? "").trim()) && !names.has((h.to_person ?? "").trim())) return false;
    if (ids && !ids.has(b)) return false;
    if (notIds?.has(b)) return false;
    if (q.since !== undefined || q.until !== undefined) {
      const t = eventTime(h as { occurred_at: string });
      if (Number.isNaN(t) || (q.since !== undefined && t < since) || (q.until !== undefined && t >= until)) return false;
    }
    const text = q.text;
    if (text && ![h.batch_id, h.from_person, h.to_person, h.recorded_by, h.note].some((v) => has(v, text)) && !list.some((r) => has(r.item_id, text)))
      return false;
    return true;
  };
  const time = (r: Row) => {
    const t = eventTime(r as { occurred_at: string });
    return Number.isNaN(t) ? -Infinity : t;
  };
  const found = [...byBatch].filter(([b, list]) => matches(b, list)).sort((a, b) => time(b[1][0]) - time(a[1][0]));
  const groups = new Map<string, Row>();
  for (const [b, list] of byBatch) {
    if (!inPool(b)) continue;
    const g = Object.fromEntries(RECEIPT_GROUP_COLS.map((c) => [c, list[0][c] ?? ""]));
    groups.set(JSON.stringify(g), g);
  }
  return {
    total: found.length,
    rows: found.slice(q.offset, q.offset + q.limit).map(([, list]) => ({ head: list[0], items: list.length })),
    groups: [...groups.values()],
  };
}
