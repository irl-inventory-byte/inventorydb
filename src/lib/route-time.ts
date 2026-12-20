import { latLngIn } from "./booking-sheet";
import { getSwitching } from "./store";

/**
 * Road time and distance from a city hub to businesses.
 * - With GOOGLE_MAPS_API_KEY ("Routes API" on): Google's computeRouteMatrix, driving, with traffic.
 * - Without it (the free choice, 2026-12-16): OpenStreetMap. OSRM's public server gives the driving time
 *   (no traffic) and Nominatim turns plain addresses into a position. Both are free, need no key, and ask
 *   for light use: Nominatim at most 1 lookup a second, so addresses are looked up one by one and kept.
 */

const ENDPOINT = "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix";
const MAX_DEST_PER_CALL = 25;
const TIMEOUT_MS = 15_000;

export type Place = { latLng: [number, number] } | { address: string };
export type RouteResult = { minutes: number; km: number } | { error: string };

export function hasMapsKey() {
  return Boolean(process.env.GOOGLE_MAPS_API_KEY);
}

/** Road times can always be worked out: Google with a key, OpenStreetMap (free) without. */
export function mapsSource(): "google" | "free" {
  return hasMapsKey() ? "google" : "free";
}

/** Runs `fn` on every item, at most `limit` at a time, keeping the order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Short links already followed (they never change), so a re-upload of the same sheet is instant. */
const shortLinks = new Map<string, Place | undefined>();

/** Only Google's own short-link hosts are followed (never an arbitrary address from the sheet). */
const SHORT_LINK = /^https:\/\/(maps\.app\.goo\.gl|goo\.gl|g\.co)\//i;

/**
 * What the sheet's location cell points at: a position ("12.97, 77.64" or a Maps link with one in it),
 * a Google short link (followed to find the position), or else plain address text that Google looks up.
 */
export async function placeOf(cell: string): Promise<Place | undefined> {
  const text = cell.trim();
  if (!text) return undefined;
  const direct = latLngIn(text);
  if (direct) return { latLng: direct };
  if (SHORT_LINK.test(text)) {
    if (shortLinks.has(text)) return shortLinks.get(text);
    const found = await followShortLink(text);
    if (shortLinks.size > 5000) shortLinks.clear();
    shortLinks.set(text, found);
    return found;
  }
  if (/^https?:\/\//i.test(text)) {
    const q = /[?&](?:q|query|destination|daddr)=([^&]+)/.exec(text);
    if (q) return { address: decodeURIComponent(q[1].replace(/\+/g, " ")) };
    const place = /\/maps\/place\/([^/@]+)/.exec(text);
    if (place) return { address: decodeURIComponent(place[1].replace(/\+/g, " ")) };
    return undefined;
  }
  return { address: text };
}

/** Follows a Google Maps short link (a few redirects) to the position or address it points at. */
async function followShortLink(link: string): Promise<Place | undefined> {
  let url = link;
  for (let hop = 0; hop < 4; hop++) {
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      const next = res.headers.get("location");
      if (!next) break;
      url = new URL(next, url).toString();
      const found = latLngIn(url);
      if (found) return { latLng: found };
      const q = /[?&](?:q|query)=([^&]+)/.exec(url);
      if (q && !SHORT_LINK.test(url)) return { address: decodeURIComponent(q[1].replace(/\+/g, " ")) };
    } catch {
      break;
    }
  }
  return undefined;
}

const waypoint = (p: Place) =>
  "latLng" in p
    ? { waypoint: { location: { latLng: { latitude: p.latLng[0], longitude: p.latLng[1] } } } }
    : { waypoint: { address: p.address } };

/**
 * Road time from one hub to each place, leaving at `departAt` (traffic is used when that is in the
 * future; otherwise the current traffic). One result per place, in the same order.
 */
export async function roadTimes(hub: [number, number], places: Place[], departAt: number): Promise<RouteResult[]> {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return freeRoadTimes(hub, places);
  const out: RouteResult[] = places.map(() => ({ error: "Google Maps found no road route." }));
  for (let start = 0; start < places.length; start += MAX_DEST_PER_CALL) {
    const chunk = places.slice(start, start + MAX_DEST_PER_CALL);
    const body: Record<string, unknown> = {
      origins: [waypoint({ latLng: hub })],
      destinations: chunk.map(waypoint),
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_AWARE",
      languageCode: "en-IN",
      regionCode: "IN",
    };
    if (departAt > Date.now() + 60_000) body.departureTime = new Date(departAt).toISOString();
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "originIndex,destinationIndex,duration,distanceMeters,status,condition",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const msg = e instanceof Error && e.name === "TimeoutError" ? "Google Maps took too long to answer." : "Could not reach Google Maps.";
      chunk.forEach((_, i) => (out[start + i] = { error: msg }));
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error("[route-time] Google Maps error", res.status, text.slice(0, 500));
      const msg =
        res.status === 403 || res.status === 401
          ? "Google Maps refused the key (check that the Routes API is turned on for it)."
          : `Google Maps error (${res.status}).`;
      chunk.forEach((_, i) => (out[start + i] = { error: msg }));
      continue;
    }
    const data = (await res.json()) as { destinationIndex?: number; duration?: string; distanceMeters?: number; condition?: string; status?: { code?: number; message?: string } }[];
    for (const el of Array.isArray(data) ? data : []) {
      const i = el.destinationIndex ?? 0;
      if (el.condition !== "ROUTE_EXISTS" || !el.duration) {
        out[start + i] = { error: el.status?.message ? `Google Maps: ${el.status.message}` : "Google Maps could not find this location." };
        continue;
      }
      out[start + i] = { minutes: Math.ceil(Number.parseInt(el.duration, 10) / 60), km: Math.round((el.distanceMeters ?? 0) / 100) / 10 };
    }
  }
  return out;
}

// ---------- Free: OpenStreetMap (OSRM driving times + Nominatim address lookup) ----------

const OSRM = "https://router.project-osrm.org/table/v1/driving/";
const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const USER_AGENT = "IRL-Inventory/1.0 (Instawork QC tracker booking upload)";
const OSRM_MAX_DEST = 90; // the public server allows about 100 points per request
const geocoded = new Map<string, [number, number] | null>();
let lastLookup = 0;

const PHOTON = "https://photon.komoot.io/api/";
/** Photon refused or failed: skip it until then (ms), so each address goes straight to Nominatim. */
let photonDownUntil = 0;

/**
 * Address lookups are also kept in the database (table geo_cache), so a business address is looked up on
 * the free map only once, even after a restart. "Not found" answers are kept for a week, then tried again.
 */
const NOT_FOUND_RETRY_MS = 7 * 86_400_000;
async function fromDb(k: string): Promise<[number, number] | null | undefined> {
  const pool = getSwitching()?.pool;
  if (!pool) return undefined;
  try {
    const res = await pool.query<{ lat: number | null; lng: number | null; looked_at: string }>(
      "select lat, lng, looked_at from geo_cache where address = $1", [k]);
    const r = res.rows[0];
    if (!r) return undefined;
    if (r.lat === null || r.lng === null) return Date.now() - Date.parse(r.looked_at) < NOT_FOUND_RETRY_MS ? null : undefined;
    return [r.lat, r.lng];
  } catch {
    return undefined; // table missing or DB busy: just look it up
  }
}
function toDb(k: string, hit: [number, number] | null) {
  const pool = getSwitching()?.pool;
  if (!pool) return;
  pool.query(
    `insert into geo_cache (address, lat, lng, looked_at) values ($1, $2, $3, $4)
     on conflict (address) do update set lat = excluded.lat, lng = excluded.lng, looked_at = excluded.looked_at`,
    [k, hit?.[0] ?? null, hit?.[1] ?? null, new Date().toISOString()],
  ).catch(() => undefined);
}
function remember(k: string, hit: [number, number] | null) {
  if (geocoded.size > 20_000) geocoded.clear();
  geocoded.set(k, hit);
  toDb(k, hit);
}

/**
 * A plain address → position. Photon (OpenStreetMap data, no strict rate limit) first, several at a time;
 * Nominatim (one a second) only when Photon fails. Results are kept, so a re-upload is instant.
 */
async function geocode(address: string): Promise<[number, number] | null | "error"> {
  const k = address.trim().toLowerCase();
  if (geocoded.has(k)) return geocoded.get(k)!;
  const kept = await fromDb(k);
  if (kept !== undefined) {
    geocoded.set(k, kept);
    return kept;
  }
  if (Date.now() < photonDownUntil) return nominatim(address, k);
  try {
    // Biased towards India (lat/lon of its middle); India-only results kept.
    const url = `${PHOTON}?${new URLSearchParams({ q: address, limit: "3", lang: "en", lat: "20.6", lon: "78.9" })}`;
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = (await res.json()) as { features?: { geometry?: { coordinates?: [number, number] }; properties?: { countrycode?: string } }[] };
      const f = (data.features ?? []).find((x) => (x.properties?.countrycode ?? "IN").toUpperCase() === "IN" && x.geometry?.coordinates);
      const hit = f ? ([f.geometry!.coordinates![1], f.geometry!.coordinates![0]] as [number, number]) : null;
      remember(k, hit);
      return hit;
    }
    photonDownUntil = Date.now() + 10 * 60_000;
  } catch {
    photonDownUntil = Date.now() + 10 * 60_000;
  }
  return nominatim(address, k);
}

/** A plain address → position, via Nominatim (India only, at most one lookup a second, results kept). */
let nominatimQueue: Promise<unknown> = Promise.resolve();
async function nominatim(address: string, k: string): Promise<[number, number] | null | "error"> {
  // One at a time, even when called from several lookups at once.
  const turn = nominatimQueue.then(() => nominatimNow(address, k));
  nominatimQueue = turn.catch(() => undefined);
  return turn;
}
async function nominatimNow(address: string, k: string): Promise<[number, number] | null | "error"> {
  const wait = lastLookup + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastLookup = Date.now();
  try {
    const url = `${NOMINATIM}?${new URLSearchParams({ q: address, format: "json", limit: "1", countrycodes: "in" })}`;
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      console.error("[route-time] address lookup error", res.status);
      return "error";
    }
    const data = (await res.json()) as { lat?: string; lon?: string }[];
    const hit = data[0] && data[0].lat && data[0].lon ? ([Number(data[0].lat), Number(data[0].lon)] as [number, number]) : null;
    remember(k, hit);
    return hit;
  } catch {
    return "error";
  }
}

/** A plain address → position (free lookup, kept in memory), or undefined when it can't be found. */
export async function locate(address: string): Promise<[number, number] | undefined> {
  const found = await geocodeLoose(address);
  return found && found !== "error" ? found : undefined;
}

/**
 * Like geocode, but when the full address isn't on the free map (long shop/street lines often aren't),
 * tries what follows it: each comma-separated tail (area, landmark, pin code, city), then the 6-digit
 * pin code with the city. Only gives up when none of those is found.
 */
async function geocodeLoose(address: string): Promise<[number, number] | null | "error"> {
  const first = await geocode(address);
  if (first && first !== "error") return first;
  const parts = address.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean);
  // At most three more lookups (the free map allows about one a second): the pin code with the city
  // (shared by many rows, so usually already known), then the area + city, then the street + area + city.
  const tries: string[] = [];
  const pin = /\b([1-9][0-9]{2})\s?([0-9]{3})\b/.exec(address);
  const last = (parts[parts.length - 1] ?? "").replace(/\b[1-9][0-9]{2}\s?[0-9]{3}\b/, "").trim();
  if (pin) tries.push(`${pin[1]}${pin[2]}${last ? `, ${last}` : ""}`);
  for (const n of [2, 3]) if (parts.length > n) tries.push(parts.slice(-n).join(", "));
  let error = first === "error";
  for (const t of [...new Set(tries)]) {
    if (t.replace(/[^a-z]/gi, "").length < 3 && !/[0-9]{6}/.test(t)) continue;
    const found = await geocode(/india/i.test(t) ? t : `${t}, India`);
    if (found === "error") error = true;
    else if (found) return found;
  }
  return error ? "error" : null;
}

async function freeRoadTimes(hub: [number, number], places: Place[]): Promise<RouteResult[]> {
  const out: RouteResult[] = places.map(() => ({ error: "No road route found." }));
  // Addresses are looked up several at a time; positions need no lookup.
  const points = await mapLimit(places, 6, async (p, i): Promise<[number, number] | undefined> => {
    if ("latLng" in p) return p.latLng;
    const found = await geocodeLoose(p.address);
    if (found === "error") out[i] = { error: "Could not look up this address right now. Try again, or use a lat, long or Maps link." };
    else if (!found) out[i] = { error: "Could not find this address on the map. Use a lat, long or Maps link." };
    return found && found !== "error" ? found : undefined;
  });
  const known = points.map((pt, i) => (pt ? i : -1)).filter((i) => i >= 0);
  for (let start = 0; start < known.length; start += OSRM_MAX_DEST) {
    const chunk = known.slice(start, start + OSRM_MAX_DEST);
    // OSRM wants "longitude,latitude"; the hub is point 0.
    const coords = [hub, ...chunk.map((i) => points[i]!)].map(([lat, lng]) => `${lng},${lat}`).join(";");
    const url = `${OSRM}${coords}?sources=0&annotations=duration,distance`;
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const data = (await res.json()) as { code?: string; durations?: (number | null)[][]; distances?: (number | null)[][] };
      if (!res.ok || data.code !== "Ok" || !data.durations) {
        console.error("[route-time] free map error", res.status, data.code);
        chunk.forEach((i) => (out[i] = { error: "The free map service had a problem. Try again in a minute." }));
        continue;
      }
      chunk.forEach((i, j) => {
        const sec = data.durations![0][j + 1];
        const m = data.distances?.[0][j + 1];
        if (sec == null) return;
        out[i] = { minutes: Math.ceil(sec / 60), km: Math.round((m ?? 0) / 100) / 10 };
      });
    } catch (e) {
      const msg = e instanceof Error && e.name === "TimeoutError" ? "The free map service took too long to answer." : "Could not reach the free map service.";
      chunk.forEach((i) => (out[i] = { error: msg }));
    }
  }
  return out;
}
