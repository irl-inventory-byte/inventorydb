import { bookingCityKey } from "@/lib/booking-sheet";

type Place = { hub_id: string; name: string; city?: string };
type Officer = { person_id: string; name: string; mobile?: string; linked_user?: string; hub: string };
export type Location = { id: string; name: string; city: string };
export type BookingFo = ReturnType<typeof bookingFo>;
export function cityOfHub(h?: Place) {
  return h?.city?.trim() || h?.name?.trim() || "";
}
export function bookingFo(person: Officer, hub?: Place) {
  const city = cityOfHub(hub);
  const email = person.linked_user?.trim() || "";
  const label = `${person.name} (${city || 'No city'}) — ${email || 'Email missing'}`;
  return { id: person.person_id, city: bookingCityKey(city), label, email, phone: person.mobile || "" };
}
export function cityRoster<T extends { hub: string }>(people: T[], hubs: Place[], id: string) {
  const city = bookingCityKey(cityOfHub(hubs.find(h => h.hub_id === id)));
  const local = new Set(hubs.filter(h => city && bookingCityKey(cityOfHub(h)) === city).map(h => h.hub_id));
  return people.filter(p => local.has(p.hub));
}
