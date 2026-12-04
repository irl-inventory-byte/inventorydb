import type { Row } from "../schema";
import type { EventQuery } from "./backend";

/** Whether the query asks for anything at all (an empty list matches nothing). */
export function isEmptyQuery(q: EventQuery): boolean {
  return [q.itemIds, q.batchIds, q.eventIds, q.actions].some((l) => l !== undefined && l.length === 0);
}

/** The same filter as PostgresBackend.queryEvents, in memory: for backends without a targeted read. */
export function matchEvents(rows: Row[], q: EventQuery): Row[] {
  if (isEmptyQuery(q)) return [];
  const sets = {
    item_id: q.itemIds && new Set(q.itemIds),
    batch_id: q.batchIds && new Set(q.batchIds),
    event_id: q.eventIds && new Set(q.eventIds),
    action: q.actions && new Set(q.actions),
  };
  return rows.filter((r) => {
    for (const [col, set] of Object.entries(sets)) if (set && !set.has(r[col])) return false;
    if (q.since !== undefined && !(r.occurred_at >= q.since)) return false;
    if (q.until !== undefined && !(r.occurred_at < q.until)) return false;
    return true;
  });
}
