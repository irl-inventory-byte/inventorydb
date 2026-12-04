// Test helper: an in-memory Store holding the given rows (the same event reads as the database, worked out in memory).
import { ACTIVITY_ACTIONS, activitySince, type EventFacts } from "../src/lib/dashboard";
import type { Item, ItemEvent, Row, TabName } from "../src/lib/schema";
import { countRows, itemTypeOf, latestRows } from "../src/lib/store/event-query";
import { MemoryBackend } from "../src/lib/store/memory";
import { Store } from "../src/lib/store/store";

export async function storeWith(tabs: Partial<Record<TabName, readonly object[]>>): Promise<Store> {
  const backend = new MemoryBackend();
  await backend.ensureTabs();
  for (const [tab, rows] of Object.entries(tabs)) await backend.append(tab as TabName, rows as unknown as Row[]);
  return new Store(backend);
}

/** The same EventFacts as loadEventFacts, worked out synchronously from these rows (for tests that can't await). */
export function factsFrom(items: readonly Item[], events: readonly ItemEvent[], now: Date, days: number, endOffsetDays = 0): EventFacts {
  const rows = events as unknown as Row[];
  const types = new Map(items.map((i) => [i.item_id, itemTypeOf(i as unknown as Row)]));
  const typeOfItem = (id: string) => types.get(id);
  const latest = (by: "time" | "seq") =>
    new Map(latestRows(rows, {}, { by }, typeOfItem).map((r) => [r.item_id, r as unknown as ItemEvent]));
  return {
    lastByTime: latest("time"),
    lastBySeq: latest("seq"),
    activity: countRows(rows, { since: activitySince(now, days, endOffsetDays), actions: ACTIVITY_ACTIONS }, ["day", "action", "hub"], typeOfItem),
  };
}
