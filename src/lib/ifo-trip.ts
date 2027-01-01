/**
 * IFO TRIPS (requested 2026-12-19, layout mockups/ifo-trip-preview.html). Pure rules only, so the pages and
 * scripts/test-ifo-trip.mts agree; the table is read and written in lib/ifo-trip-store.ts.
 *
 * Admin creates a trip: IFO, from city, to city, date and how many of each item (the IFO can't change them).
 * The IFO then does the steps in order: a photo of each item type on the trip (plus optional photos of other
 * items; user 2026-12-21) → items receipt PDF → photo + location leaving the hub (road time to the airport) →
 * at the airport (rough landing time) → landed (the other city's hub and road time to it) → reached the hub.
 * A trip "by cab" (user 2026-12-21) skips the airport and landed steps: leaving the hub shows the road time
 * straight to the other hub. The IM of the destination city then counts the items and confirms "all correct"
 * or "short".
 *
 * Return to the starting hub: the desk can add a return when creating a trip. It is its own trip row
 * (return_of = the going trip) with the same steps, shown to the IFO once they reach the other city's hub;
 * the IM of the city they return to counts the items.
 */

export const IFO_TRAVEL_VIEWER = "pprajwal@ailabs.instawork.com";

export const IFO_DESK_EMAILS = [
  "vd@ailabs.instawork.com",
  "as@ailabs.instawork.com",
  "ahonnappakudarikotagi@ailabs.instawork.com",
  IFO_TRAVEL_VIEWER,
  "mjoshi@ailabs.instawork.com",
];

// Rejecting a pending photo does not grant trip management or final approval.
const PHOTO_REJECTORS = [...IFO_DESK_EMAILS, "ayadav@instawork.com"];

export function canRejectIfoPhoto(user: { email?: string | null; viewOnly?: boolean }) {
  return !user.viewOnly && PHOTO_REJECTORS.includes(user.email?.trim().toLowerCase() ?? "");
}

export function canManageIfoTrips(user: { email?: string | null }): boolean {
  return IFO_DESK_EMAILS.includes(String(user.email ?? "").trim().toLowerCase());
}

/** "07:30" → "7:30 am"; "" stays "". */
export function timeText(hhmm: string): string {
  const m = /^([0-9]{2}):([0-9]{2})$/.exec(hhmm);
  if (!m) return hhmm;
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "am" : "pm"}`;
}

export const TRIP_ITEMS = [
  ["rigs", "Rigs"],
  ["sd_cards", "SD cards"],
  ["power_banks", "Power banks"],
  ["ethernet", "Ethernet cables"],
  ["apple_adapters", "Apple adapters"],
  ["android_adapters", "Android adapters"],
  ["bags", "Bags"],
] as const;
export type TripItem = (typeof TRIP_ITEMS)[number][0];
export type ItemCounts = Partial<Record<TripItem, number>>;

export const PHOTO_STEPS = ["left_hub", "airport", "landed", "arrived"] as const;
export type PhotoStep = (typeof PHOTO_STEPS)[number];
export type Step = "photos" | "receipt" | PhotoStep;
export const STEPS: Step[] = ["photos", "receipt", ...PHOTO_STEPS];

export type TripMode = "flight" | "cab";
export const MODE_LABEL: Record<TripMode, string> = { flight: "✈ Flight", cab: "🚕 Cab" };
export const modeOf = (t: Pick<IfoTrip, "mode">): TripMode => (t.mode === "cab" ? "cab" : "flight");

/** The steps of this trip, in order (a cab trip has no airport / landed steps). */
export function stepsOf(t: Pick<IfoTrip, "mode">): Step[] {
  return modeOf(t) === "cab" ? ["photos", "receipt", "left_hub", "arrived"] : STEPS;
}
export const photoStepsOf = (t: Pick<IfoTrip, "mode">) => stepsOf(t).filter((s): s is PhotoStep => s !== "photos" && s !== "receipt");

/** Optional photos of items not in the list ("other_1" … "other_5"). */
export const OTHER_PHOTOS = 5;
export const otherKey = (n: number) => `other_${n}`;
export const isOtherKey = (k: string) => /^other_[1-5]$/.test(k);

export interface PhotoLocation { lat: number; lng: number; area?: string }
export function parsePhotoLocation(latitude: string, longitude: string): PhotoLocation | null {
  if (![latitude, longitude].every(v => /^-?\d{1,3}(?:\.\d+)?$/.test(v))) return null;
  const lat = Number(latitude), lng = Number(longitude);
  // Reject a missing-fix placeholder even if both fields contain numbers.
  if (lat === 0 && lng === 0) return null;
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

export type PhotoRole = "owner" | "admin" | "finalOwner";
export type PhotoApproval = { email: string; name: string; at: string };
export interface PhotoReviews {
  rejected?: PhotoApproval & { reason: string };
  // A separate stamp keeps any previous creator/reviewer approvals intact.
  finalOwner?: PhotoApproval;
  owner?: PhotoApproval;
  admin?: PhotoApproval;
}
export function photoVerified(photo: PhotoReviews) {
  if (photo.rejected) return false;
  return !!photo.finalOwner || (!!photo.owner && !!photo.admin && photo.owner.email !== photo.admin.email);
}

export interface ItemPhoto extends PhotoReviews {
  location?: PhotoLocation | null;
  url: string;
  name: string;
  at: string;
}

/** Item types that need a photo: every item on the trip. */
export function photoKeys(t: Pick<IfoTrip, "items">): TripItem[] {
  return TRIP_ITEMS.map(([k]) => k).filter((k) => (t.items[k] ?? 0) > 0);
}

/** Every item type has its photo (trips whose receipt went in before photos were added count as done). */
export function photosDone(t: Pick<IfoTrip, "items" | "photos" | "receipt">): boolean {
  return !!t.receipt || photoKeys(t).every((k) => !!t.photos?.[k]);
}

export interface CheckIn extends PhotoReviews {
  area?: string;
  at: string;
  lat: number;
  lng: number;
  photo: string;
  /** Metres from the place this step is meant to be at (hub or airport); undefined when unknown. */
  away?: number;
  /** Where the ETA points (airport or hub), for a map link. */
  target?: [number, number];
  eta_label?: string;
  /** IST timestamp the ETA points at. */
  eta_at?: string;
  note?: string;
}

export type DeliveryStop = {city: string; items: ItemCounts};
export type StopCheck = Pick<IfoTrip, 'received' | 'received_at' | 'received_by' | 'received_note' | 'result'>;
export interface IfoTrip {
  stops?: DeliveryStop[];
  stop_results?: Record<string, StopCheck>;
  stop_key?: 'arrived' | `stop_${number}`;
  stop_number?: number;
  /** Derived for later deliveries only; the original flight check-ins belong to the first leg. */
  inbound?: { departedAt?: string; hubEta?: string };
  trip_note?: string;
  trip_id: string;
  ifo_id: string;
  ifo_name: string;
  from_city: string;
  to_city: string;
  travel_date: string;
  /** Time the IFO leaves the hub, "HH:MM" (24h); "" on trips made before it was added. */
  travel_time: string;
  items: ItemCounts;
  /** "flight" (default; also older trips) or "cab". */
  mode: TripMode;
  /** One photo per item type (key = item) and optional "other_N" photos. */
  photos: Record<string, ItemPhoto>;
  /** For a return trip: the going trip's id; "" otherwise. */
  return_of: string;
  receipt: string;
  receipt_name: string;
  receipt_at: string;
  /** Receipts after the first (user 2026-12-23: an IFO may have more than one). */
  more_receipts: ItemPhoto[];
  checkins: Partial<Record<PhotoStep | `stop_${number}` | `depart_${number}`, CheckIn>>;
  received: ItemCounts;
  received_at: string;
  received_by: string;
  received_note: string;
  result: "" | "ok" | "short";
  created_at: string;
  created_by: string;
  owner_email?: string;
  cancel_at: string;
  cancel_by: string;
}

/** Item counts from a form or stored JSON: whole numbers 0–999 only; zeros are dropped. */
export function cleanCounts(get: (key: TripItem) => unknown): ItemCounts {
  const out: ItemCounts = {};
  for (const [k] of TRIP_ITEMS) {
    const raw = String(get(k) ?? "").trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 999) throw new Error(`Enter a whole number from 0 to 999 for ${labelOf(k)}.`);
    if (n > 0) out[k] = n;
  }
  return out;
}

/** Every items receipt of the trip, first one first. */
export function receiptsOf(t: Pick<IfoTrip, "receipt" | "receipt_name" | "receipt_at" | "more_receipts">): ItemPhoto[] {
  return t.receipt ? [{ url: t.receipt, name: t.receipt_name, at: t.receipt_at }, ...(t.more_receipts ?? [])] : [];
}

/** At most this many receipt PDFs per trip. */
export const MAX_RECEIPTS = 10;

export const labelOf = (k: TripItem) => TRIP_ITEMS.find(([x]) => x === k)?.[1] ?? k;
export const totalOf = (c: ItemCounts) => TRIP_ITEMS.reduce((s, [k]) => s + (c[k] ?? 0), 0);

export function isDone(t: IfoTrip, s: Step): boolean {
  return s === "photos" ? photosDone(t) : s === "receipt" ? !!t.receipt : !!t.checkins[s];
}

/** The step the IFO does next, or "" when all are done (or the trip is cancelled). */
export function nextStep(t: IfoTrip): Step | "" {
  if (t.cancel_at) return "";
  return stepsOf(t).find((s) => !isDone(t, s)) ?? "";
}

export const STEP_LABEL: Record<Step, string> = {
  photos: "Item photos",
  receipt: "Items receipt",
  left_hub: "Left hub",
  airport: "At airport",
  landed: "Landed",
  arrived: "Reached hub",
};

/** Where the IFO is now, in a few words. */
export function whereNow(t: IfoTrip): { text: string; tone: "grey" | "amber" | "green" | "red" } {
  if (t.cancel_at) return { text: "Cancelled", tone: "grey" };
  if (t.result === "ok") return { text: "Reached, all items correct", tone: "green" };
  if (t.result === "short") return { text: "Reached, items short", tone: "red" };
  if (t.checkins.arrived) return { text: `Reached ${t.to_city} hub, to check`, tone: "green" };
  if (t.inbound) return t.inbound.departedAt
    ? { text: `Left ${t.from_city} hub · Next: ${t.to_city}`, tone: "amber" }
    : { text: `Awaiting departure from ${t.from_city} hub`, tone: "grey" };
  if (t.stops?.length) {
    const next = t.stops.findIndex((_,i) => !t.checkins[`stop_${i+1}`]);
    if (next > 0) {
      const action = t.checkins[`depart_${next}`] ? "Left" : "Reached";
      return {text:`${action} ${t.stops[next-1].city} hub · Next: ${t.stops[next].city}`, tone:"amber"};
    }
  }
  if (t.checkins.landed) return { text: `Landed in ${t.stops?.[0]?.city ?? t.to_city}`, tone: "amber" };
  if (t.checkins.airport) return { text: `At airport (${t.from_city})`, tone: "amber" };
  if (t.checkins.left_hub) return { text: `Left ${t.from_city} hub`, tone: "amber" };
  if (t.receipt) return { text: "Items receipt uploaded, not left", tone: "grey" };
  if (Object.keys(t.photos ?? {}).length) return { text: photosDone(t) ? "Item photos done, receipt next" : "Uploading item photos", tone: "grey" };
  return { text: "Not started", tone: "grey" };
}

/** Each item where the IM's count differs from what Admin set: [item, sent, received]. */
export function mismatches(sent: ItemCounts, got: ItemCounts): [TripItem, number, number][] {
  return TRIP_ITEMS.map(([k]) => [k, sent[k] ?? 0, got[k] ?? 0] as [TripItem, number, number]).filter(([, a, b]) => a !== b);
}

/** Straight-line distance in km. */
export function kmBetween(a: [number, number], b: [number, number]): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Rough gate-to-gate flight time: 30 min for take-off and landing plus the air distance at ~750 km/h. */
export function flightMinutes(km: number): number {
  return Math.round(30 + (km / 750) * 60);
}

/** Time from the airport photo to boarding (security, waiting at the gate). */
export const AIRPORT_WAIT_MIN = 60;

/** Within this many metres of the hub or airport counts as "there". */
export const NEAR_M = 1500;

/** Main airport per city (lower-case city name or code → [lat, lng]); other cities are looked up on the map. */
export const AIRPORTS: Record<string, { code: string; pos: [number, number] }> = {
  bangalore: { code: "BLR", pos: [13.1986, 77.7066] },
  bengaluru: { code: "BLR", pos: [13.1986, 77.7066] },
  pune: { code: "PNQ", pos: [18.5821, 73.9197] },
  hyderabad: { code: "HYD", pos: [17.2403, 78.4294] },
  bhopal: { code: "BHO", pos: [23.2875, 77.3374] },
  indore: { code: "IDR", pos: [22.7218, 75.8011] },
  nagpur: { code: "NAG", pos: [21.0922, 79.0472] },
  mangalore: { code: "IXE", pos: [12.9613, 74.8901] },
  mangaluru: { code: "IXE", pos: [12.9613, 74.8901] },
  kolhapur: { code: "KLH", pos: [16.6647, 74.2894] },
  mumbai: { code: "BOM", pos: [19.0896, 72.8656] },
  delhi: { code: "DEL", pos: [28.5562, 77.1] },
  "new delhi": { code: "DEL", pos: [28.5562, 77.1] },
  chennai: { code: "MAA", pos: [12.9941, 80.1709] },
  kolkata: { code: "CCU", pos: [22.6547, 88.4467] },
  goa: { code: "GOI", pos: [15.3808, 73.8314] },
  ahmedabad: { code: "AMD", pos: [23.0734, 72.6266] },
  jaipur: { code: "JAI", pos: [26.8242, 75.8122] },
  kochi: { code: "COK", pos: [10.152, 76.4019] },
  coimbatore: { code: "CJB", pos: [11.03, 77.0434] },
  lucknow: { code: "LKO", pos: [26.7606, 80.8893] },
  chandigarh: { code: "IXC", pos: [30.6735, 76.7885] },
  visakhapatnam: { code: "VTZ", pos: [17.7212, 83.2245] },
  vizag: { code: "VTZ", pos: [17.7212, 83.2245] },
  mysore: { code: "MYQ", pos: [12.23, 76.6558] },
  mysuru: { code: "MYQ", pos: [12.23, 76.6558] },
};

export function airportOf(city: string) {
  return AIRPORTS[city.trim().toLowerCase()];
}

/**
 * "Who to send next" on /ifo-trips (user, 2026-12-19: pick by turn, not at random). From app trips only
 * (user's choice), cancelled trips left out. A trip counts as travelled once it is started (a check-in) or its
 * leave time has passed. Last travelled = the latest such trip's last check-in time, else its leave time.
 */
export interface IfoTurn {
  ifo_id: string;
  name: string;
  /** IST timestamp; "" = never travelled. */
  last: string;
  /** Whole hours since `last`; undefined when never. */
  hours?: number;
  trips: number;
  monthTrips: number;
  now: "free" | "on_trip" | "assigned";
  /** For "assigned": when the next trip leaves (IST timestamp). */
  nextAt: string;
}

/** The trip's leave time as an IST timestamp (start of day when no time was entered). */
export function leaveAt(t: Pick<IfoTrip, "travel_date" | "travel_time">): string {
  const time = /^[0-9]{2}:[0-9]{2}$/.test(t.travel_time) ? t.travel_time : "00:00";
  return `${t.travel_date}T${time}:00+05:30`;
}

/** Latest check-in time on the trip ("" when none). */
export function lastCheckIn(t: Pick<IfoTrip, "checkins">): string {
  let best = "";
  for (const check of Object.values(t.checkins ?? {})) {
    const at = check?.at ?? "";
    if (at && (!best || Date.parse(at) > Date.parse(best))) best = at;
  }
  return best;
}

export function ifoTurns(ifos: { person_id: string; name: string }[], trips: IfoTrip[], nowMs: number): IfoTurn[] {
  const nowIst = new Date(nowMs + 5.5 * 3_600_000).toISOString().slice(0, 7);
  const byIfo = new Map<string, IfoTrip[]>();
  for (const trip of trips) {
    if (trip.cancel_at) continue;
    const group = byIfo.get(trip.ifo_id);
    if (group) group.push(trip);
    else byIfo.set(trip.ifo_id, [trip]);
  }
  const out = ifos.map((p): IfoTurn => {
    let last = "";
    let trips_ = 0;
    let month = 0;
    let onTrip = false;
    let nextAt = "";
    for (const t of byIfo.get(p.person_id) ?? []) {
      const leave = leaveAt(t);
      const seen = lastCheckIn(t);
      const finished = !!t.checkins?.arrived || !!t.result;
      const started = !!seen || !!t.result;
      if (started && !finished) onTrip = true;
      if (!started && Date.parse(leave) > nowMs) {
        if (!nextAt || Date.parse(leave) < Date.parse(nextAt)) nextAt = leave;
        continue;
      }
      trips_++;
      if (t.travel_date.slice(0, 7) === nowIst) month++;
      const when = seen || leave;
      if (!last || Date.parse(when) > Date.parse(last)) last = when;
    }
    return {
      ifo_id: p.person_id,
      name: p.name,
      last,
      hours: last ? Math.max(0, Math.floor((nowMs - Date.parse(last)) / 3_600_000)) : undefined,
      trips: trips_,
      monthTrips: month,
      now: onTrip ? "on_trip" : nextAt ? "assigned" : "free",
      nextAt,
    };
  });
  // Free first; among them never-travelled first, then the longest wait; ties: fewer trips, then name.
  const rank = (x: IfoTurn) => (x.now === "free" ? 0 : x.now === "assigned" ? 1 : 2);
  return out.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.hours ?? Infinity) - (a.hours ?? Infinity) ||
      a.trips - b.trips ||
      a.name.localeCompare(b.name),
  );
}

export { durationHours as hoursText, durationMinutes as minutesText } from "./duration";

/** Stop desk edits before they could invalidate evidence supplied by an IFO or IM. */
export function canEditTrip(t: IfoTrip) {
  return !t.cancel_at && !t.result && !t.received_at && !t.receipt && !t.more_receipts?.length &&
    !Object.keys(t.photos ?? {}).length && !Object.keys(t.checkins ?? {}).length;
}

export type TripPlan = Pick<IfoTrip, "ifo_id" | "ifo_name" | "from_city" | "to_city" | "travel_date" | "travel_time" | "mode" | "items" | "trip_note" | "stops">;
export function planKey(t: TripPlan) {
  return JSON.stringify([t.ifo_id, t.ifo_name, t.from_city, t.to_city, t.travel_date, t.travel_time, t.mode, t.trip_note ?? "", t.stops ?? [],
    ...TRIP_ITEMS.map(([key]) => t.items[key] ?? 0)]);
}

export function tripEditError(current: IfoTrip, change: TripPlan, related?: IfoTrip): string {
  if (!canEditTrip(current)) return "This trip has started, finished or been cancelled and can no longer be edited.";
  const when = (t: TripPlan) => `${t.travel_date}T${t.travel_time}`;
  if (current.return_of) {
    if (change.stops?.length) return "Return trips must go directly to the starting hub.";
    if (!related || related.cancel_at || related.trip_id !== current.return_of) return "The going trip is unavailable.";
    if (change.ifo_id !== related.ifo_id || change.from_city !== related.to_city || change.to_city !== related.from_city)
      return "Change the IFO or cities on the going trip, not the return.";
    if (modeOf(related) === "cab" && change.mode !== "cab") return "A cab trip must return by cab.";
    if (when(change) <= when(related)) return "The return must leave after the going trip.";
  } else if (related) {
    if (!canEditTrip(related)) return "The return has already started. This trip is locked.";
    if (when(change) >= when(related)) return "The going trip must leave before the return. Edit the return timing first.";
  }
  return "";
}
