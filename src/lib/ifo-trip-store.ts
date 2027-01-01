import { deliveries, overallCheck } from './ifo-stops';
import type { StopCheck } from './ifo-trip';
import { randomUUID } from "node:crypto";
import { SHARED_CITY } from "./ifo-cities";
import { sameCity } from "./booking-sheet";
import { MAP_PINS } from "./hub-pins";
import { parseLatLng, readHubSheet } from "./hub-sheet";
import { canRejectIfoPhoto, canManageIfoTrips, airportOf, planKey, tripEditError, type TripPlan, type PhotoApproval, type PhotoRole, type IfoTrip } from "./ifo-trip";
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
  "trip_id, ifo_id, ifo_name, from_city, to_city, travel_date, travel_time, items, mode, photos, return_of, receipt, receipt_name, receipt_at, more_receipts, checkins, received, received_at, received_by, received_note, result, created_at, created_by, owner_email, cancel_at, cancel_by, trip_note, stops, stop_results";

export async function listTrips(where: { ifoId?: string } = {}): Promise<IfoTrip[]> {
  const res = where.ifoId
    ? await pool().query<IfoTrip>(`select ${COLS} from ifo_trips where ifo_id = $1 order by created_at desc limit 200`, [where.ifoId])
    : await pool().query<IfoTrip>(`select ${COLS} from ifo_trips order by created_at desc, trip_id desc limit 500`);
  return res.rows;
}

/** Rank only the scheduling fields in the same 200-trip window as My trip.
 * Keep the decision and the two possible detail reads in one fresh snapshot. */
export async function currentTrip(ifoId: string) {
  if (!ifoId) return { trip: undefined, going: undefined, more: 0 };
  const { rows } = await pool().query<IfoTrip & { selected: boolean; open_count: number }>(
    `with recent as materialized (
       select trip_id, return_of, travel_date, travel_time, created_at, cancel_at,
              result <> '' or checkins->>'arrived' is not null as finished
       from ifo_trips where ifo_id = $1 order by created_at desc, trip_id desc limit 200
     ), ranked as (
       select t.*, not t.finished and (g.trip_id is null or g.finished or g.cancel_at <> '') as ready
       from recent t left join recent g on g.trip_id = t.return_of
       where t.cancel_at = ''
     ), chosen as (
       select trip_id, return_of, (count(*) filter (where ready) over ())::int as open_count
       from ranked order by ready desc, case when ready then travel_date end,
         case when ready then travel_time end, case when ready then created_at end,
         created_at desc, trip_id desc limit 1
     )
     select ${COLS}, trip_id = (select trip_id from chosen) as selected,
            (select open_count from chosen) as open_count
     from ifo_trips where ifo_id = $1 and trip_id in (
       select trip_id from chosen union all
       select trip_id from recent where trip_id = (select nullif(return_of, '') from chosen)
     )`, [ifoId]);
  const trip = rows.find(row => row.selected);
  return { trip, going: rows.find(row => !row.selected), more: Math.max(0, (trip?.open_count ?? 0) - 1) };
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

type NewTrip = Pick<IfoTrip, "stops" | "trip_note" | "ifo_id" | "ifo_name" | "from_city" | "to_city" | "travel_date" | "travel_time" | "items" | "mode" | "created_at" | "created_by"> & { owner_email: string };

/** A trip, and (when given) its return trip, saved together. Returns the going trip's id. */
export async function insertTrip(t: NewTrip, back?: Omit<NewTrip, "ifo_id" | "ifo_name" | "created_at" | "created_by" | "owner_email">) {
  await refuseIfViewOnly();
  const id = `trip-${randomUUID().slice(0, 8)}`;
  const sql = `insert into ifo_trips (trip_id, ifo_id, ifo_name, from_city, to_city, travel_date, travel_time, items, mode, return_of, created_at, created_by, owner_email, trip_note, stops)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`;
  const row = (tid: string, x: NewTrip, of: string) => [tid, x.ifo_id, x.ifo_name, x.from_city, x.to_city, x.travel_date, x.travel_time, JSON.stringify(x.items), x.mode, of, x.created_at, x.created_by, x.owner_email, x.trip_note ?? "", JSON.stringify(x.stops ?? [])];
  const client = await pool().connect();
  try {
    await client.query("begin");
    await client.query(sql, row(id, t, ""));
    if (back) await client.query(sql, row(`trip-${randomUUID().slice(0, 8)}`, { ...t, ...back, stops: [], trip_note: back.trip_note ?? "" }, id));
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return id;
}

/**
 * A return trip added later (user 2026-12-21: the return ticket is often booked after the going trip).
 * Only for a going trip that isn't cancelled and has no return yet (a cancelled return can be replaced).
 * Returns the new trip's id, or undefined when that isn't allowed.
 */
export async function insertReturn(going: IfoTrip, back: Omit<NewTrip, "ifo_id" | "ifo_name">): Promise<string | undefined> {
  await refuseIfViewOnly();
  const id = `trip-${randomUUID().slice(0, 8)}`;
  const client = await pool().connect();
  try {
    await client.query("begin");
    // A second simultaneous submit must see the first return after waiting for the lock.
    await client.query("select trip_id from ifo_trips where trip_id=$1 for update", [going.trip_id]);
    const res = await client.query(
      `insert into ifo_trips (trip_id, ifo_id, ifo_name, from_city, to_city, travel_date, travel_time, items, mode, return_of, created_at, created_by, owner_email, trip_note)
       select $1, g.ifo_id, g.ifo_name, $2, $3, $4, $5, $6, $7, g.trip_id, $8, $9, $16, $17 from (select * from ifo_trips where trip_id=$10 for update) g
       where g.ifo_id=$11 and g.from_city=$3 and g.to_city=$2 and g.mode=$12 and g.travel_date=$13 and g.travel_time=$14 and g.items=$15::jsonb and g.stops=$18::jsonb and g.return_of = '' and g.cancel_at = ''
         and not exists (select 1 from ifo_trips r where r.return_of = g.trip_id and r.cancel_at = '')
       returning trip_id`,
      [id, back.from_city, back.to_city, back.travel_date, back.travel_time, JSON.stringify(back.items), back.mode, back.created_at, back.created_by, going.trip_id, going.ifo_id, going.mode, going.travel_date, going.travel_time, JSON.stringify(going.items), back.owner_email, back.trip_note ?? "", JSON.stringify(going.stops ?? [])],
    );
    await client.query("commit");
    return res.rowCount ? id : undefined;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Lock the outbound first for both edits and return creation. Read the return after acquiring that lock. */
export async function saveTripPlan(id: string, version: string, change: TripPlan): Promise<string> {
  await refuseIfViewOnly();
  const client = await pool().connect();
  const stale = "The trip changed. Refresh and review it before saving again.";
  try {
    await client.query("begin");
    const going = (await client.query<IfoTrip>(
      `select ${COLS} from ifo_trips where trip_id = (select coalesce(nullif(return_of,''),trip_id) from ifo_trips where trip_id=$1) for update`, [id])).rows[0];
    const backs = going ? (await client.query<IfoTrip>(
      `select ${COLS} from ifo_trips where return_of=$1 and cancel_at='' for update`, [going.trip_id])).rows : [];
    const back = backs[0];
    const current = going?.trip_id === id ? going : back?.trip_id === id ? back : undefined;
    const error = !current || !going || backs.length > 1 || planKey(current) !== version ? stale :
      tripEditError(current, change, current.return_of ? going : back);
    if (error) {
      await client.query("rollback");
      return error;
    }
    const c = change;
    await client.query(`update ifo_trips set ifo_id=$2, ifo_name=$3, from_city=$4, to_city=$5,
      travel_date=$6, travel_time=$7, mode=$8, items=$9, trip_note=$10, stops=$11 where trip_id=$1`,
      [id, c.ifo_id, c.ifo_name, c.from_city, c.to_city, c.travel_date, c.travel_time, c.mode, JSON.stringify(c.items), c.trip_note ?? "", JSON.stringify(c.stops ?? [])]);
    if (back && id === going.trip_id) {
      await client.query(`update ifo_trips set ifo_id=$2, ifo_name=$3, from_city=$4, to_city=$5, mode=$6 where trip_id=$1`,
        [back.trip_id, c.ifo_id, c.ifo_name, c.to_city, c.from_city, c.mode === "cab" ? "cab" : back.mode]);
    }
    await client.query("commit");
    return "";
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Cancels the trip and its return (if any) that isn't checked by the IM yet. True when the trip itself was cancelled. */
export async function cancelWithReturn(id: string, at: string, by: string): Promise<boolean> {
  await refuseIfViewOnly();
  const res = await pool().query(
    `update ifo_trips set cancel_at = $2, cancel_by = $3 where (trip_id = $1 or return_of = $1) and cancel_at = '' and result = '' returning trip_id`,
    [id, at, by],
  );
  return res.rows.some((r) => r.trip_id === id);
}

/** Sets one item photo, only while the items receipt is not uploaded (a photo can be replaced until then). */
export async function setItemPhoto(trip: IfoTrip, key: string, value: object): Promise<boolean> {
  await refuseIfViewOnly();
  const res = await pool().query(
    `update ifo_trips set photos = photos || jsonb_build_object($2::text, $3::jsonb) where trip_id = $1 and cancel_at = '' and receipt = ''
       and ifo_id=$4 and items=$5::jsonb and travel_date=$6 and travel_time=$7 and from_city=$8 and to_city=$9 and mode=$10 and stops=$11::jsonb`,
    [trip.trip_id, key, JSON.stringify(value), trip.ifo_id, JSON.stringify(trip.items), trip.travel_date, trip.travel_time, trip.from_city, trip.to_city, trip.mode, JSON.stringify(trip.stops ?? [])],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Adds receipts after the first, only until the IFO has left the hub. */
export async function addMoreReceipts(id: string, files: object[]): Promise<boolean> {
  await refuseIfViewOnly();
  const res = await pool().query(
    `update ifo_trips set more_receipts = more_receipts || $2::jsonb
     where trip_id = $1 and cancel_at = '' and receipt <> '' and not (checkins ? 'left_hub')`,
    [id, JSON.stringify(files)],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Sets the given columns; JSON columns are passed as objects. Only when `onlyIf` (SQL on the row) holds. */
export async function updateTrip(id: string, set: Partial<IfoTrip>, onlyIf = "true"): Promise<boolean> {
  await refuseIfViewOnly();
  const keys = Object.keys(set) as (keyof IfoTrip)[];
  const json = new Set(["items", "checkins", "received", "photos", "more_receipts"]);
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
  if (city === SHARED_CITY) return undefined;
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
  if (city === SHARED_CITY) return undefined;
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

// Record only this review. Concurrent approvals merge; replacing a photo replaces
// the whole object, so stale pages cannot sign off on a new upload.
export async function approveTripPhoto(trip: IfoTrip, key: string, checkin: boolean, url: string, role: PhotoRole, stamp: PhotoApproval) {
  if (canManageIfoTrips(stamp) !== (role === 'finalOwner')) return false;
  return saveReview(trip, key, checkin, url, role, stamp);
}

export async function rejectTripPhoto(trip: IfoTrip, key: string, checkin: boolean, url: string, stamp: PhotoApproval & {reason: string}) {
  if (!canRejectIfoPhoto(stamp) || !stamp.reason.trim() || stamp.reason.length > 500) return false;
  return saveReview(trip, key, checkin, url, 'rejected', stamp);
}

async function saveReview(trip: IfoTrip, key: string, checkin: boolean, url: string, role: PhotoRole | 'rejected', stamp: PhotoApproval) {
  await refuseIfViewOnly();
  const column = checkin ? "checkins" : "photos";
  const result = await pool().query(
    `update ifo_trips set ${column} = jsonb_set(${column}, array[$2::text, $3::text], $4::jsonb)
     where trip_id = $1 and cancel_at = '' and owner_email = $5 and created_by = $6
       and ${column} -> $2::text ->> $7::text = $8
       and ${column} -> $2::text -> $3::text is null
       and ${column} -> $2::text -> 'finalOwner' is null
       and ${column} -> $2::text -> 'rejected' is null
       and (case when $3::text in ('finalOwner', 'rejected') then
         (${column} -> $2::text -> 'owner' is null or ${column} -> $2::text -> 'admin' is null
          or ${column} -> $2::text -> 'owner' ->> 'email' = ${column} -> $2::text -> 'admin' ->> 'email')
       else (${column} -> $2::text -> $9::text ->> 'email') is distinct from $10 end)`,
    [trip.trip_id, key, role, JSON.stringify(stamp), trip.owner_email ?? "", trip.created_by,
      checkin ? "photo" : "url", url, role === "owner" ? "admin" : "owner", stamp.email],
  );
  return result.rowCount === 1;
}

/** Serialize hub checks on the trip. The final check computes the overall result, even if hubs confirm out of order. */
export async function confirmStop(id: string, key: string, check: StopCheck) {
  await refuseIfViewOnly();
  const client = await pool().connect();
  try {
    await client.query('begin');
    const trip = (await client.query<IfoTrip>(`select ${COLS} from ifo_trips where trip_id=$1 and cancel_at='' and result='' for update`, [id])).rows[0];
    const rows = trip && deliveries(trip);
    const stop = rows?.find(row=>row.stop_key===key);
    if (!stop?.checkins.arrived || stop.result) {
      await client.query('rollback');
      return false;
    }
    const results = {...trip.stop_results,[key]:check};
    const checks = rows.map(row=>results[row.stop_key!]);
    const total = checks.every(Boolean) ? overallCheck(checks) : undefined;
    await client.query(`update ifo_trips set stop_results=$2, result=$3, received=$4,
      received_at=$5,received_by=$6,received_note=$7 where trip_id=$1`,
      [id,JSON.stringify(results),total?.result ?? '',JSON.stringify(total?.received ?? {}),total?.received_at ?? '',total?.received_by ?? '',total?.received_note ?? '']);
    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(()=>{});
    throw error;
  } finally { client.release(); }
}
