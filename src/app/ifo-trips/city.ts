import { SHARED_CITY, SHARED_HUBS } from "@/lib/ifo-cities";
import { getStore } from "@/lib/store";

/** An IM's city: the city of their hub in Manage people ("" when not linked or no hub). */
export async function imCity(personId: string): Promise<string> {
  if (!personId) return "";
  const store = getStore();
  const [people, hubs] = await Promise.all([store.list("people"), store.list("hubs")]);
  const hubId = people.find((p) => p.person_id === personId)?.hub;
  const hub = hubs.find((h) => h.hub_id === hubId);
  return (hub?.city || hub?.name || "").trim();
}

/** Cities that have an active hub, for the trip form. */
export async function hubCities(): Promise<string[]> {
  const hubs = await getStore().list("hubs");
  const seen = new Map<string, string>();
  for (const h of hubs) {
    if (h.active === "false") continue;
    const c = (h.city || "").trim();
    if (c && !seen.has(c.toLowerCase())) seen.set(c.toLowerCase(), c);
  }
  if (SHARED_HUBS.every(city => seen.has(city.toLowerCase()))) {
    seen.set(SHARED_CITY.toLowerCase(), SHARED_CITY);
  }
  return [...seen.values()].sort();
}
