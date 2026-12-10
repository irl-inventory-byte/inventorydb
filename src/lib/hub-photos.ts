import type { Hub, Person, Role } from "./schema";

/**
 * Hub Overview photos: IMs upload photos of their own city's hub, admins of any city; every other
 * role can only look. Photos are shrunk in the browser to a JPEG data: URL and kept in `hub_photos`.
 */

export const HUB_ROOMS = [
  "Inventory room",
  "Kitchen",
  "FO waiting area",
  "Parking",
  "Washroom",
  "Bedroom",
  "Outside / entrance",
  "Other",
] as const;

/** Longest data: URL accepted (the browser shrinks each photo below this). */
export const MAX_PHOTO_CHARS = 260_000;
/** Photos per upload (the server action body limit is 10 MB). */
export const MAX_PHOTOS_PER_UPLOAD = 8;
/** Photos kept per room of one city. */
export const MAX_PHOTOS_PER_ROOM = 12;

export const cityOfHub = (h: Pick<Hub, "city" | "name">) => (h.city ?? "").trim() || h.name;

/** The cities this login may upload to: every city for admins, the IM's own hub city for IMs. */
export function uploadCities(
  user: { role: Role; personId?: string },
  hubs: Hub[],
  people: Person[],
): { all: boolean; cities: Set<string> } {
  if (user.role === "admin") return { all: true, cities: new Set() };
  if (user.role !== "im" || !user.personId) return { all: false, cities: new Set() };
  const me = people.find((p) => p.person_id === user.personId);
  const hub = me ? hubs.find((h) => h.hub_id === me.hub) : undefined;
  return { all: false, cities: new Set(hub ? [cityOfHub(hub).toLowerCase()] : []) };
}

export function canUploadTo(rights: { all: boolean; cities: Set<string> }, city: string): boolean {
  return rights.all || rights.cities.has(city.trim().toLowerCase());
}
