import { randomUUID } from "node:crypto";
import { sameCity } from "./booking-sheet";
import { MAP_PINS } from "./hub-pins";
import { parseLatLng, readHubSheet } from "./hub-sheet";
import { airportOf, type IfoTrip } from "./ifo-trip";
import { locate, roadTimes } from "./route-time";
import { getSwitching } from "./store";
import { refuseIfViewOnly } from "./store/view-only";

/**
 * IFO trips table (`ifo_trips`, db/schema.sql), read and written straight in Replit Postgres (the store's
 * kept tables are not used: trips are few and every page wants them fresh). Also where the hub and airport
 * positions for the trip's road / flight times are found. Rules are in lib/ifo-trip.ts.
 */

function pool() {
  const p = getSwitching()?.pool;
  if (!p) throw new Error("IFO trips need the Replit database (DATABASE_URL).");
  return p;
}

const COLS =
  "trip_id, ifo_id, ifo_name, from_city, to_city, travel_date, travel_time, items, receipt, receipt_name, receipt_at, checkins, received, received_at, received_by, received_note, result, created_at, created_by, cancel_at, cancel_by";

export async function listTrips(where: { ifoId?: string } = {}): Promise<IfoTrip[]> {
  const res = where.ifoId
    ? await pool().query<IfoTrip>(`select ${COLS} from ifo_trips where ifo_id = $1 order by created_at desc limit 200`, [where.ifoId])
    : await pool().query<IfoTrip>(`select ${COLS} from ifo_trips order by created_at desc limit 500`);
  return res.rows;
}

/** Every trip not cancelled (no row limit), for the "who to send next" counts. Only the columns those need. */
export async function activeTripsForTurns(): Promise<IfoTrip[]> {
  const res = await pool().query<IfoTrip>(
    `select trip_id, ifo_id, travel_date, travel_time, checkins, result, cancel_at from ifo_trips where cancel_at = ''`,
  );
  return res.rows;
}

export async function getTrip(id: string): Promise<IfoTrip | undefined> {
  const res = await pool().query<IfoTrip>(`select ${COLS} from ifo_trips where trip_id = $1`, [id]);
  return res.rows[0];
}

export async function insertTrip(t: Pick<IfoTrip, "ifo_id" | "ifo_name" | "from_city" | "to_city" | "travel_date" | "travel_time" | "items" | "created_at" | "created_by">) {
  await refuseIfViewOnly();
  const id = `trip-${randomUUID().slice(0, 8)}`;
  await pool().query(
    `insert into ifo_trips (trip_id, ifo_id, ifo_name, from_city, to_city, travel_date, travel_time, items, created_at, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, t.ifo_id, t.ifo_name, t.from_city, t.to_city, t.travel_date, t.travel_time, JSON.stringify(t.items), t.created_at, t.created_by],
  );
  return id;
}

/** Sets the given columns; JSON columns are passed as objects. Only when `onlyIf` (SQL on the row) holds. */
export async function updateTrip(id: string, set: Partial<IfoTrip>, onlyIf = "true"): Promise<boolean> {
  await refuseIfViewOnly();
  const keys = Object.keys(set) as (keyof IfoTrip)[];
  const json = new Set(["items", "checkins", "received"]);
  const vals = keys.map((k) => (json.has(k) ? JSON.stringify(set[k]) : set[k]));
  const res = await pool().query(
    `update ifo_trips set ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} where trip_id = $1 and (${onlyIf})`,
    [id, ...vals],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Adds one check-in under checkins[step], only if that step isn't done yet. */
export async function addCheckIn(id: string, step: string, value: object): Promise<boolean> {
  await refuseIfViewOnly();
  const res = await pool().query(
    `update ifo_trips set checkins = checkins || jsonb_build_object($2::text, $3::jsonb)
     where trip_id = $1 and cancel_at = '' and not (checkins ? $2)`,
    [id, step, JSON.stringify(value)],
  );
  return (res.rowCount ?? 0) > 0;
}

/** The city's hub, the same place Hub Overview shows: fixed pin, sheet map column, sheet address, else city centre. */
export async function hubPosition(city: string): Promise<{ pos: [number, number]; rough: boolean } | undefined> {
  const pin = Object.entries(MAP_PINS).find(([c]) => sameCity(c, city))?.[1];
  if (pin) return { pos: pin.pos, rough: false };
  const sheet = await readHubSheet().catch(() => ({ rows: [] as Awaited<ReturnType<typeof readHubSheet>>["rows"] }));
  const row = sheet.rows.find((r) => sameCity(r.city, city));
  for (const f of row?.fields ?? []) {
    if (f.section !== "map") continue;
    const ll = parseLatLng(f.value);
    if (ll) return { pos: ll, rough: false };
  }
  const parts = (row?.fields ?? []).filter((f) => f.section === "address").flatMap((f) => f.value.split(",")).map((x) => x.trim()).filter(Boolean);
  for (let k = 0; k < parts.length; k++) {
    const found = await locate([...parts.slice(k), "India"].join(", "));
    if (found) return { pos: found, rough: false };
  }
  const centre = await locate(`${city}, India`);
  return centre ? { pos: centre, rough: true } : undefined;
}

export async function airportPosition(city: string): Promise<{ pos: [number, number]; code: string } | undefined> {
  const known = airportOf(city);
  if (known) return known;
  const found = await locate(`${city} airport, India`);
  return found ? { pos: found, code: city } : undefined;
}

/** Road time in minutes (free map, no traffic, unless a Google key is set); undefined when no route. */
export async function roadMinutes(from: [number, number], to: [number, number]): Promise<number | undefined> {
  try {
    const [r] = await roadTimes(from, [{ latLng: to }], Date.now());
    return r && "minutes" in r ? r.minutes : undefined;
  } catch {
    return undefined;
  }
}
