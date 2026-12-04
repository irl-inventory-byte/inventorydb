import type { Item, ItemEvent } from "./schema";

export interface Inconsistency {
  item_id: string;
  item_type: string;
  reason: string;
}

/**
 * Flags items whose stored status / last event differs from their latest event. `latest` is each item's
 * newest event in insertion order, keyed by item_id (store.latestPerItem({}, { by: "seq" })).
 */
export function findInconsistencies(items: Item[], latest: ReadonlyMap<string, ItemEvent>): Inconsistency[] {
  const problems: Inconsistency[] = [];
  for (const item of items) {
    const last = latest.get(item.item_id);
    if (!last) continue; // no events yet, e.g. loaded straight into the sheet
    if (item.last_event_id !== last.event_id) {
      problems.push({ item_id: item.item_id, item_type: item.item_type, reason: "items row is behind the latest event" });
    } else if (item.status !== last.status_after) {
      problems.push({ item_id: item.item_id, item_type: item.item_type, reason: "status differs from latest event" });
    }
  }
  return problems;
}