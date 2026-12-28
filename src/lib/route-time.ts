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
/** `rough`: the full address wasn't on the map, so the time is to its area / pin code / street instead. */
export type RouteResult = { minutes: number; km: number; point?: [number, number]; rough?: boolean } | { error: string };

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
  if (!text || text.length > 4096) return undefined;
  const link = text.match(/https?:\/\/[^\s"<>]+/i)?.[0];
  if (!link) {
    const direct = latLngIn(text);
    if (direct) return { latLng: direct };
    if (/^[+\d.(),;\s-]+$/.test(text) && !/^\d{6}$/.test(text)) return undefined;
    return { address: text };
  }
  if (!SHORT_LINK.test(link)) return mapTarget(link);
  const cached = shortLinks.get(link);
  if (cached) return cached;
  let url = link;
  for (let hop = 0; hop < 4; hop++) {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" || u.port || u.username || u.password ||
          !/^(maps\.app\.goo\.gl|goo\.gl|g\.co|(?:maps\.|www\.)?google\.(com|co\.in))$/.test(u.hostname)) break;
      const res = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      const next = res.headers.get("location");
      if (!next) break;
      url = new URL(next, u).href;
      const found = mapTarget(url);
      if (found) {
        if (shortLinks.size > 5000) shortLinks.clear();
        shortLinks.set(link, found);
        return found;
      }
    } catch { break; }
  }
  return undefined;
}

function mapTarget(link: string): Place | undefined {
  try {
    const u = new URL(link);
    if (!/^(?:maps\.|www\.)?google\.(com|co\.in)$/.test(u.hostname)) return undefined;
    const direct = latLngIn(link);
    if (direct) return { latLng: direct };
    const part = /\/maps\/(?:place|search)\/([^/@]+)/.exec(u.pathname)?.[1];
    const address = u.searchParams.get("destination") || u.searchParams.get("daddr") || u.searchParams.get("query") || u.searchParams.get("q") || (part && decodeURIComponent(part.replace(/\+/g, " ")));
    return address ? { address } : undefined;
  } catch { return undefined; }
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
let photonFails = 0;
/** At most 2 Photon requests at a time, about 4 a second, so a big sheet doesn't get refused. */
let photonBusy = 0;
let photonLast = 0;
export async function photonTurn<T>(fn: () => Promise<T>): Promise<T> {
  while (photonBusy >= 2 || Date.now() - photonLast < 250) await new Promise((r) => setTimeout(r, 60));
  photonBusy++;
  photonLast = Date.now();
  try {
    return await fn();
  } finally {
    photonBusy--;
  }
}

/**
 * Address lookups are also kept in the database (table geo_cache), so a business address is looked up on
 * the free map only once, even after a restart. "Not found" answers are kept for ten minutes, then tried again.
 */
const NOT_FOUND_RETRY_MS = 10 * 60_000;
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
  if (hit) geocoded.set(k, hit);
  toDb(k, hit);
}

/** Straight-line km between two [lat, lng] points. */
function kmApart(a: [number, number], b: [number, number]): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
/** A business is never further than this from its city hub; a hit further away is another place with the same name. */
export const NEAR_KM = 45;

/**
 * A plain address → position. Photon (OpenStreetMap data, no strict rate limit) first, several at a time;
 * Nominatim (one a second) only when Photon fails. Results are kept, so a re-upload is instant.
 * With `near` (the city hub, user 2026-12-21: too many "not found"), the search looks around the hub first,
 * fuzzy names are allowed, and only a hit within NEAR_KM of it counts (no same-name place in another state).
 */
async function geocode(address: string, near?: [number, number]): Promise<[number, number] | null | "error"> {
  const base = address.trim().toLowerCase();
  const k = near ? `${base} @${near[0].toFixed(1)},${near[1].toFixed(1)}` : base;
  if (geocoded.has(k)) return geocoded.get(k)!;
  const kept = await fromDb(k);
  if (kept !== undefined) {
    if (kept) geocoded.set(k, kept);
    return kept;
  }
  if (Date.now() < photonDownUntil) return nominatim(address, k, near);
  // Biased towards the hub (else the middle of India); India-only results kept.
  const url = `${PHOTON}?${new URLSearchParams({ q: address, limit: near ? "6" : "3", lat: String(near?.[0] ?? 20.6), lon: String(near?.[1] ?? 78.9) })}`;
  // A busy moment (429, slow answer) is tried again once; Photon is skipped for 10 min only after 3 failures in a row.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await photonTurn(() => fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) }));
      if (res.ok) {
        photonFails = 0;
        const data = (await res.json()) as { features?: { geometry?: { coordinates?: [number, number] }; properties?: { countrycode?: string } }[] };
        const f = (data.features ?? []).find((x) => {
          const c = x.geometry?.coordinates;
          if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || (x.properties?.countrycode ?? "IN").toUpperCase() !== "IN") return false;
          return !near || kmApart(near, [c[1], c[0]]) <= NEAR_KM;
        });
        const hit = f ? ([f.geometry!.coordinates![1], f.geometry!.coordinates![0]] as [number, number]) : null;
        if (!hit && near && /\b(?:bangalore|bengaluru|blr)\b/i.test(address)) return nominatim(address, k, near);
        remember(k, hit);
        return hit;
      }
      console.error("[route-time] photon", res.status);
    } catch (e) {
      console.error("[route-time] photon", (e as Error).name);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (++photonFails >= 3) photonDownUntil = Date.now() + 10 * 60_000;
  return nominatim(address, k, near);
}

/** A plain address → position, via Nominatim (India only, at most one lookup a second, results kept). */
let nominatimQueue: Promise<unknown> = Promise.resolve();
async function nominatim(address: string, k: string, near?: [number, number]): Promise<[number, number] | null | "error"> {
  // One at a time, even when called from several lookups at once.
  const turn = nominatimQueue.then(() => nominatimNow(address, k, near));
  nominatimQueue = turn.catch(() => undefined);
  return turn;
}
async function nominatimNow(address: string, k: string, near?: [number, number]): Promise<[number, number] | null | "error"> {
  const wait = lastLookup + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastLookup = Date.now();
  try {
    const q: Record<string, string> = { q: address, format: "json", limit: "1", countrycodes: "in" };
    if (near) {
      // Only inside a box around the hub (about ±45 km).
      q.viewbox = `${near[1] - 0.4},${near[0] + 0.4},${near[1] + 0.4},${near[0] - 0.4}`;
      q.bounded = "1";
    }
    const url = `${NOMINATIM}?${new URLSearchParams(q)}`;
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      console.error("[route-time] address lookup error", res.status);
      return "error";
    }
    const data = (await res.json()) as { lat?: string; lon?: string }[];
    const hit = data[0] && data[0].lat && data[0].lon ? ([Number(data[0].lat), Number(data[0].lon)] as [number, number]) : null;
    if (hit && (!hit.every(Number.isFinite) || (near && kmApart(near, hit) > NEAR_KM))) return null;
    remember(k, hit);
    return hit;
  } catch {
    return "error";
  }
}

/** A plain address → position (free lookup, kept in memory), or undefined when it can't be found. */
export async function locate(address: string, near?: [number, number]): Promise<[number, number] | undefined> {
  const found = await geocodeLoose(address, near);
  return found && found !== "error" ? found.at : undefined;
}

/** Words that never help find a place (states, country, filler); a part made only of these is skipped. */
const NOISE = /\b(india|karnataka|maharashtra|madhya pradesh|telangana|tamil nadu|kerala|post|taluk|district|dist|landmark|near|opp|opposite|behind|beside|next to|shop|no|plot|floor|flat|door|ground|first|second|1st|2nd|3rd|[0-9]+(st|nd|rd|th)?)\b/gi;
const cleanPart = (p: string) => p.replace(/landmark\s*:/gi, " ").replace(/\b(near|opp\.?|opposite|behind|beside|next to)\b/gi, " ").replace(/\b(shop|plot|door|flat)\s*(no\.?)?\s*[a-z]?-?[0-9]+[a-z]?\b/gi, " ").replace(/\s+/g, " ").trim();
const useful = (p: string) => p.replace(NOISE, " ").replace(/[^a-z]/gi, "").length >= 4;

/**
 * Like geocode, but when the full address isn't on the free map (long shop/street lines often aren't),
 * tries what follows it: the 6-digit pin code with the city, the last 2 and 3 comma parts, and then (with a
 * hub to search around) each useful part on its own with the city ("Begur, Bangalore"), so a business is
 * at least placed in its area. Only gives up when none of those is found.
 */
async function geocodeLoose(address: string, near?: [number, number]): Promise<{ at: [number, number]; rough: boolean } | null | "error"> {
  const first = await geocode(address, near);
  if (first && first !== "error") return { at: first, rough: false };
  const parts = address.split(/[,\n]+/).map((x) => cleanPart(x.trim())).filter(Boolean);
  const tries: string[] = [];
  if (near && /\b(?:bangalore|bengaluru|blr)\b/i.test(address)) {
    const local = address.replace(/\b(?:bangalore|bengaluru|blr|karnataka|india)\b/gi, "").replace(/[, ]+$/, "").trim();
    if (local) tries.push(`${local}, Bengaluru`, `${local}, Bangalore`);
  }
  const pin = /\b([1-9][0-9]{2})\s?([0-9]{3})\b/.exec(address);
  const last = (parts[parts.length - 1] ?? "").replace(/\b[1-9][0-9]{2}\s?[0-9]{3}\b/, "").trim();
  if (pin) tries.push(`${pin[1]}${pin[2]}${last ? `, ${last}` : ""}`);
  for (const n of [2, 3]) if (parts.length > n) tries.push(parts.slice(-n).join(", "));
  if (near) {
    // Each part on its own, most specific first (the last part is the city). Fuzzy matching near the hub
    // finds misspelt areas too ("kolchikamla mulki" → Kolachikambala).
    for (const p of parts.slice(0, -1)) if (useful(p)) tries.push(p);
    // A long part with no commas ("shop no a25 near sbi branch awadhpuri bhopal"): pairs of words from the
    // end, without the city word, so the area name inside it is tried ("awadhpuri", "danish nagar").
    const city = (parts.length > 1 ? parts[parts.length - 1] : "").toLowerCase();
    for (const p of parts.length > 1 ? parts.slice(0, -1) : parts) {
      const words = p.split(/\s+/).filter((w) => w.toLowerCase() !== city && !/^(bangalore|bengaluru|bhopal|pune|indore|mangalore|mangaluru|hyderabad|nagpur|kolhapur|india)$/i.test(w));
      if (words.length < 3) continue;
      for (let e = words.length; e >= 2; e--) {
        const pair = words.slice(e - 2, e).join(" ");
        if (useful(pair)) tries.push(pair);
      }
      if (useful(words[words.length - 1])) tries.push(words[words.length - 1]);
    }
  }
  let error = first === "error";
  // At most 10 more lookups per address (Photon is quick; Nominatim, if Photon is down, takes a second each).
  for (const t of [...new Set(tries)].slice(0, 10)) {
    if (t.replace(/[^a-z]/gi, "").length < 3 && !/[0-9]{6}/.test(t)) continue;
    const found = await geocode(near || /india/i.test(t) ? t : `${t}, India`, near);
    if (found === "error") error = true;
    else if (found) return { at: found, rough: true };
  }
  return error ? "error" : null;
}

/** Shown when nothing of the address is on the map; the row can still be booked with a time typed by hand. */
export const NOT_FOUND = "Address not on the map: type the FO reporting time, or put a lat, long or Maps link in the sheet.";

export const LOOKUP_DOWN = "The free map didn't answer for this address: upload again in a minute, or type the FO reporting time.";

async function freeRoadTimes(hub: [number, number], places: Place[]): Promise<RouteResult[]> {
  const out: RouteResult[] = places.map(() => ({ error: "No road route found." }));
  // Addresses are looked up several at a time; positions need no lookup.
  const rough = new Set<number>();
  const points = await mapLimit(places, 6, async (p, i): Promise<[number, number] | undefined> => {
    if ("latLng" in p) return p.latLng;
    const found = await geocodeLoose(p.address, hub);
    if (found === "error") out[i] = { error: LOOKUP_DOWN };
    else if (!found) out[i] = { error: NOT_FOUND };
    if (found && found !== "error" && found.rough) rough.add(i);
    return found && found !== "error" ? found.at : undefined;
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
        out[i] = { point: points[i], minutes: Math.ceil(sec / 60), km: Math.round((m ?? 0) / 100) / 10, ...(rough.has(i) ? { rough: true } : {}) };
      });
    } catch (e) {
      const msg = e instanceof Error && e.name === "TimeoutError" ? "The free map service took too long to answer." : "Could not reach the free map service.";
      chunk.forEach((i) => (out[i] = { error: msg }));
    }
  }
  return out;
}
