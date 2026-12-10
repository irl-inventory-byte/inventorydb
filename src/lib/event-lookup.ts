import type { Store } from "./store";
import type { ItemEvent } from "./schema";

/**
 * Each item's latest event, by event_id. Pages only ever look up `item.last_event_id`, so keeping just those
 * rows is much cheaper than a map of the whole history (~350K rows) built on every page view.
 * When the same event_id appears twice, the later row wins (same as `new Map(events.map(...))`).
 */
export function lastEventsById<E extends { event_id: string }>(
  items: readonly { last_event_id: string }[],
  events: readonly E[],
): Map<string, E> {
  const wanted = new Set<string>();
  for (const i of items) if (i.last_event_id) wanted.add(i.last_event_id);
  const byId = new Map<string, E>();
  for (const e of events) if (wanted.has(e.event_id)) byId.set(e.event_id, e);
  return byId;
}

/** Each item's latest event (item.last_event_id), by event_id, read by id from the database. */
export async function lastEventsFor(store: Store, items: readonly { last_event_id: string }[]): Promise<Map<string, ItemEvent>> {
  const rows = await store.getEventsByIds(items.map((i) => i.last_event_id));
  return new Map(rows.map((e) => [e.event_id, e]));
}
