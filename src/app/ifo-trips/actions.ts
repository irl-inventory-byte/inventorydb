"use server";

import { readStops, hubSteps, deliveries } from '@/lib/ifo-stops';
import { photoArea } from "@/lib/ifo-area";
import { stampTripImage } from "@/lib/ifo-stamp-image";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { displayName } from "@/lib/actors";
import { destinationMatches, SHARED_CITY } from "@/lib/ifo-cities";
import { sameCity } from "@/lib/booking-sheet";
import { requireRole } from "@/lib/authz";
import { allArrivalCities, canAccessIfoRecords } from "@/lib/ifo-access";
import {
  AIRPORT_WAIT_MIN,
  MAX_RECEIPTS,
  NEAR_M,
  canManageIfoTrips,
  isOtherKey,
  modeOf,
  parsePhotoLocation,
  photoKeys,
  photoStepsOf,
  receiptsOf,
  cleanCounts,
  flightMinutes,
  kmBetween,
  mismatches,
  minutesText,
  nextStep,
  type CheckIn,
  type PhotoStep,
} from "@/lib/ifo-trip";
import { returnOptions } from "./return-options";
import { confirmStop, listTrips, addCheckIn, addMoreReceipts, airportPosition, cancelWithReturn, getTrip, hubPosition, insertReturn, insertTrip, saveTripPlan, roadMinutes, setItemPhoto, updateTrip } from "@/lib/ifo-trip-store";
import { MAX_TOTAL_BYTES, saveOneFile } from "@/lib/report-files";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { hubCities, imCity } from "./city";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const go = (path: string, q: Record<string, string>): never => redirect(`${path}?${new URLSearchParams(q)}`);

type User = Awaited<ReturnType<typeof requireRole>>;
async function whoIs(user: User) {
  const people = await getStore().list("people");
  return displayName(people, user.personId ?? "") || user.name || user.email || "";
}

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

/** The IFO desk logins only (IFO_DESK_EMAILS), whatever their role. */
async function requireIfoDesk(editOnly = false) {
  const user = await requireRole();
  if (user.viewOnly || !(editOnly ? canAccessIfoRecords(user) : canManageIfoTrips(user))) redirect("/?denied=1");
  return user;
}

/** IFO DESK: a new trip for an IFO with fixed item counts. */
export async function createTrip(fd: FormData) {
  return savePlan(fd);
}

export async function editTrip(id: string, version: string, fd: FormData) {
  if (typeof id !== "string" || !/^trip-[a-f0-9]{8}$/.test(id) || typeof version !== "string")
    return go("/ifo-trips", { error: "Invalid trip." });
  return savePlan(fd, { id, version });
}

function tripNote(fd: FormData, key: "trip_note" | "return_note", fail: (error: string) => never) {
  const value = fd.get(key) ?? "";
  if (typeof value !== "string" || value.includes("\0") || value.length > 1000)
    return fail("Enter a trip note of up to 1,000 characters.");
  return value.trim();
}

async function savePlan(fd: FormData, edit?: { id: string; version: string }) {
  const user = await requireIfoDesk(!!edit);
  const page = "/ifo-trips";
  const fail = (error: string) => go(page, edit ? { error, edit: edit.id } : { error });
  const note = tripNote(fd, "trip_note", fail);
  const people = await getStore().list("people");
  const ifo = people.find((p) => p.person_id === field(fd, "ifo") && p.role === "ifo" && p.active !== "false");
  if (!ifo) fail("Pick the IFO.");
  const from = field(fd, "from");
  let to = field(fd, "to");
  const date = field(fd, "date");
  const time = field(fd, "time");
  if (!from || !to) fail("Pick both cities.");
  if (from.toLowerCase() === to.toLowerCase()) fail("The two cities must be different.");
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) fail("Pick the travel date.");
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) fail("Pick the timing.");
  // Only a moment later than now (user 2026-12-21).
  const nowLocal = istTimestamp().slice(0, 16);
  if (`${date}T${time}` <= nowLocal) fail("The travel date and time must be later than now.");
  let items;
  try {
    items = cleanCounts((k) => fd.get(`n_${k}`));
  } catch (e) {
    return fail((e as Error).message);
  }
  if (!Object.keys(items).length) fail("Enter how many of at least one item.");
  const mode = field(fd, "mode") === "cab" ? "cab" : "flight";

  const cities = await hubCities();
  if (!cities.includes(from) || !cities.includes(to) || sameCity(from, to)) return fail("Choose two different active hub cities.");
  let stops;
  try {
    const plan = readStops(fd, cities, from, {city:to,items});
    stops = plan.stops;
    items = plan.items;
    to = plan.destination;
  } catch (error) { return fail((error as Error).message); }
  if (edit) {
    const day = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return fail("Choose a valid date.");
    if (!["flight", "cab"].includes(field(fd, "mode"))) return fail("Choose flight or cab.");
    let error;
    try {
      error = await saveTripPlan(edit.id, edit.version, {
        ifo_id: ifo!.person_id, ifo_name: ifo!.name, from_city: from, to_city: to,
        travel_date: date, travel_time: time, items, mode, stops, trip_note: note,
      });
    } catch {
      console.error("[ifo-trips] edit failed", { tripId: edit.id });
      return fail("Could not save the trip. Refresh and try again.");
    }
    if (error) return fail(error);
    for (const path of [page, "/ifo-trip", "/ifo-trips/arrivals"]) revalidatePath(path);
    return go(page, { ok: `Trip updated for ${ifo!.name}: ${from} → ${to}, ${date} at ${time} IST.` });
  }

  // Return to the starting city (user 2026-12-21): its own trip with the same steps. Blank return counts = the same items.
  let back;
  if (fd.get("ret") === "on") {
    const rDate = field(fd, "ret_date");
    const rTime = field(fd, "ret_time");
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(rDate)) go(page, { error: "Pick the return date." });
    if (rDate < date) go(page, { error: "The return date can't be before the travel date." });
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(rTime)) go(page, { error: "Pick the return timing." });
    if (`${rDate}T${rTime}` <= `${date}T${time}`) go(page, { error: "The return must leave after the going trip." });
    let rItems;
    try {
      rItems = cleanCounts((k) => fd.get(`r_${k}`));
    } catch (e) {
      return go(page, { error: `Return: ${(e as Error).message}` });
    }
    const anyTyped = [...fd.keys()].some((k) => k.startsWith("r_") && field(fd, k) !== "");
    if (!anyTyped) rItems = items;
    if (!Object.keys(rItems!).length) go(page, { error: "Return: enter how many of at least one item." });
    back = { trip_note: tripNote(fd, "return_note", fail), from_city: to, to_city: from, travel_date: rDate, travel_time: rTime, items: rItems!, mode: (mode === "cab" || field(fd, "ret_mode") === "cab" ? "cab" : "flight") as "cab" | "flight" }; // going by cab → back by cab (user 2026-12-21)
  }
  await insertTrip(
    {
      ifo_id: ifo!.person_id,
      ifo_name: ifo!.name,
      from_city: from,
      to_city: to,
      travel_date: date,
      travel_time: time,
      trip_note: note,
      stops,
      items,
      mode,
      created_at: istTimestamp(),
      created_by: await whoIs(user),
      owner_email: user.email!.trim().toLowerCase(),
    },
    back,
  );
  revalidatePath(page);
  go(page, { ok: `Trip created for ${ifo!.name}${back ? ", with the return" : ""}.` });
}

/** IM quick return: only the original arrival and the new item counts come from the form. */
export async function createImReturn(fd: FormData) {
  const user = await requireRole("im");
  if (user.role !== "im" || user.viewOnly || !user.email) redirect("/?denied=1");
  const page = "/ifo-trips/arrivals";
  const fail = (error: string) => go(page, {error});
  const id = field(fd, "arrival");
  if (!/^trip-[a-f0-9]{8}$/.test(id)) return fail("Select an IFO who has arrived at your hub.");
  let items;
  try {
    items = cleanCounts(k => fd.get(`n_${k}`));
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!Object.keys(items).length) return fail("Enter at least one item for the return trip.");
  const [city, trips] = await Promise.all([imCity(user.personId ?? ""), listTrips()]);
  const going = returnOptions(trips, city).find(tr => tr.trip_id === id);
  if (!going) return fail("This arrival is no longer available at your hub or already has a return.");
  const now = istTimestamp();
  let saved;
  try {
    saved = await insertReturn(going, {
      from_city: going.to_city, to_city: going.from_city, mode: modeOf(going), items,
      travel_date: now.slice(0,10), travel_time: now.slice(11,16), created_at: now,
      created_by: await whoIs(user), owner_email: user.email.trim().toLowerCase(),
    });
  } catch {
    console.error({event:"ifo_im_return_failed", trip:id});
    return fail("Could not save the return. Refresh and check the trip before retrying.");
  }
  if (!saved) return fail("The trip changed or already has a return. Refresh and try again.");
  console.info({event:"ifo_im_return_created", trip:saved});
  for (const path of [page, "/ifo-trip", "/ifo-trips"]) revalidatePath(path);
  go(page, {ok:`Return created for ${going.ifo_name}: ${going.to_city} → ${going.from_city} at ${now.slice(11,16)} IST.`});
}

/** IFO DESK: add the return to a going trip later, once its ticket is booked (user 2026-12-21). */
export async function addReturn(fd: FormData) {
  const user = await requireIfoDesk();
  const page = "/ifo-trips";
  const going = await getTrip(field(fd, "id"));
  if (!going || going.return_of || going.cancel_at) return go(page, { error: "That trip can't get a return." });
  const rDate = field(fd, "ret_date");
  const rTime = field(fd, "ret_time");
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(rDate)) go(page, { error: "Pick the return date." });
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(rTime)) go(page, { error: "Pick the return timing." });
  if (`${rDate}T${rTime}` <= istTimestamp().slice(0, 16)) go(page, { error: "The return date and time must be later than now." });
  if (`${rDate}T${rTime}` <= `${going.travel_date}T${going.travel_time}`) go(page, { error: "The return must leave after the going trip." });
  let items;
  try {
    items = cleanCounts((k) => fd.get(`r_${k}`));
  } catch (e) {
    return go(page, { error: `Return: ${(e as Error).message}` });
  }
  const anyTyped = [...fd.keys()].some((k) => k.startsWith("r_") && field(fd, k) !== "");
  if (!anyTyped) items = going.items; // blank = the same items come back
  if (!Object.keys(items).length) go(page, { error: "Return: enter how many of at least one item." });
  // Going by cab → back by cab (user 2026-12-21).
  const mode = modeOf(going) === "cab" || field(fd, "ret_mode") === "cab" ? "cab" : "flight";
  const id = await insertReturn(going, {
    trip_note: tripNote(fd, "return_note", error => go(page, {error})),
    from_city: going.to_city,
    to_city: going.from_city,
    travel_date: rDate,
    travel_time: rTime,
    items,
    mode,
    created_at: istTimestamp(),
    created_by: await whoIs(user),
    owner_email: user.email!.trim().toLowerCase(),
  });
  revalidatePath(page);
  go(page, id ? { ok: `Return trip added for ${going.ifo_name}.` } : { error: "That trip already has a return, or was cancelled." });
}

/** IFO DESK: cancel a trip that hasn't been checked by the IM. */
export async function cancelTrip(fd: FormData) {
  const user = await requireIfoDesk();
  // Cancelling a going trip cancels its return too.
  const ok = await cancelWithReturn(field(fd, "id"), istTimestamp(), await whoIs(user));
  revalidatePath("/ifo-trips");
  go("/ifo-trips", ok ? { ok: "Trip cancelled." } : { error: "That trip is already finished or cancelled." });
}

async function ownTrip(id: string) {
  const user = await requireRole("ifo");
  const trip = await getTrip(id);
  if (!trip || !user.personId || trip.ifo_id !== user.personId) go("/ifo-trip", { error: "That trip is not yours." });
  if (trip!.cancel_at) go("/ifo-trip", { error: "That trip was cancelled." });
  return { user, trip: trip! };
}

export async function previewPhotoArea(latitude: string, longitude: string) {
  await requireRole("ifo");
  if (typeof latitude !== "string" || typeof longitude !== "string") return;
  const location = parsePhotoLocation(latitude, longitude);
  if (location) return photoArea(location);
}

async function saveStampedPhoto(fd: FormData, photo: File, location: {lat:number;lng:number}, email: string) {
  const at = Number(field(fd, "photoAt"));
  const age = Date.now() - at;
  if (!Number.isSafeInteger(at) || age < -120_000 || age > 15 * 60_000)
    throw new Error("Photo time missing or out of date. Check your phone clock and retake the photo.");
  const area = await photoArea(location);
  const stamped = await stampTripImage(photo, at, {...location, area});
  return {...await saveOneFile(stamped, "image", email), area};
}

/** IFO, step 1: a photo of one item type on the trip (or an optional "other items" photo); replaceable until the receipt. */
export async function uploadItemPhoto(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  const key = field(fd, "key");
  if (!(photoKeys(trip) as string[]).includes(key) && !isOtherKey(key)) go("/ifo-trip", { error: "Unknown item. Refresh the page." });
  if (trip.receipt) go("/ifo-trip", { error: "The receipt is already uploaded, so the item photos are locked." });
  const location = parsePhotoLocation(field(fd, "lat"), field(fd, "lng"));
  if (!location) return go("/ifo-trip", { error: "GPS coordinates are required. Allow location and retry." });
  const photo = fd.get("photo");
  if (!(photo instanceof File) || !photo.size) go("/ifo-trip", { error: "Choose or take the photo first." });
  let saved;
  try {
    saved = await saveStampedPhoto(fd, photo as File, location, user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }
  const ok = await setItemPhoto(trip, key, { location: {...location, area:saved.area}, url: saved.url, name: saved.name, at: istTimestamp() });
  revalidatePath("/ifo-trip");
  go("/ifo-trip", ok ? { ok: "Photo and location saved." } : { error: "The trip changed or photos are locked. Refresh before trying again." });
}

/** The PDFs picked in a receipt form (one or more), checked before any is stored. */
function pickedPdfs(fd: FormData, room: number): File[] {
  const files = fd.getAll("file").filter((v): v is File => v instanceof File && v.size > 0);
  if (!files.length) go("/ifo-trip", { error: "Choose the items receipt PDF." });
  if (files.length > room) go("/ifo-trip", { error: `At most ${MAX_RECEIPTS} receipts per trip.` });
  if (files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) go("/ifo-trip", { error: "The receipts together must be under 20 MB. Upload them a few at a time." });
  return files;
}

async function savePdfs(files: File[], by: string) {
  const at = istTimestamp();
  const saved = [];
  for (const f of files) {
    const s = await saveOneFile(f, "pdf", by);
    saved.push({ url: s.url, name: s.name, at });
  }
  return saved;
}

/** IFO, step 2: the items receipt, PDF only (after every item photo). One or more PDFs (user 2026-12-23). */
export async function uploadReceipt(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  if (nextStep(trip) !== "receipt") go("/ifo-trip", { error: "Upload a photo of each item first." });
  const files = pickedPdfs(fd, MAX_RECEIPTS);
  let saved;
  try {
    saved = await savePdfs(files, user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }
  const [first, ...rest] = saved;
  await updateTrip(trip.trip_id, { receipt: first.url, receipt_name: first.name, receipt_at: first.at, more_receipts: rest }, "receipt = ''");
  revalidatePath("/ifo-trip");
  go("/ifo-trip", { ok: saved.length > 1 ? `${saved.length} items receipts uploaded.` : "Items receipt uploaded." });
}

/** IFO: more receipts after the first, until they leave the hub. */
export async function addReceipts(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  if (!trip.receipt || trip.checkins.left_hub || trip.cancel_at) go("/ifo-trip", { error: "Receipts can be added only until you leave the hub." });
  const files = pickedPdfs(fd, MAX_RECEIPTS - receiptsOf(trip).length);
  let saved;
  try {
    saved = await savePdfs(files, user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }
  const ok = await addMoreReceipts(trip.trip_id, saved);
  revalidatePath("/ifo-trip");
  go("/ifo-trip", ok ? { ok: saved.length > 1 ? `${saved.length} more receipts added.` : "Receipt added." } : { error: "Receipts can be added only until you leave the hub." });
}

/** IFO: verify the next photo step and measure distance from its expected location. */
export async function checkIn(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  const step = field(fd, "step");
  const next = nextStep(trip);
  const stops = hubSteps(trip);
  const pending = stops.find(stop=>!stop.photo);
  const expected = next === 'arrived' ? pending?.key : next;
  if (!next || !photoStepsOf(trip).includes(next as PhotoStep) || step !== expected)
    return go("/ifo-trip", { error: "Do the steps in order. Refresh the page." });
  // Resolve the route from the verified trip and ordered step, never from client-supplied cities.
  const onward = next === "arrived" && pending?.departure ? pending : undefined;
  const from = onward?.city ?? stops[0].fromCity;
  const destination = onward ? onward.nextCity : next === "arrived" ? pending!.city : stops[0].city;
  if (onward && !destination) return go("/ifo-trip", { error: "No next delivery hub. Refresh the trip." });
  const location = parsePhotoLocation(field(fd, "lat"), field(fd, "lng"));
  if (!location) return go("/ifo-trip", { error: "GPS coordinates are required. Allow location and retry." });
  const { lat, lng } = location;
  const photo = fd.get("photo");
  if (!(photo instanceof File) || !photo.size) go("/ifo-trip", { error: "Take a photo first." });
  let saved;
  try {
    saved = await saveStampedPhoto(fd, photo as File, location, user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }

  const here: [number, number] = [lat, lng];
  const now = Date.now();
  const c: CheckIn = { at: istTimestamp(), lat, lng, area:saved.area, photo: saved.url };
  const awayFrom = (p?: [number, number]) => (p ? Math.round(kmBetween(here, p) * 1000) : undefined);
  const etaRoad = async (target: [number, number] | undefined, what: string) => {
    if (!target) return;
    c.target = target;
    const m = await roadMinutes(here, target);
    if (m === undefined) {
      c.eta_label = `Road time to ${what}: not found on the map`;
      return;
    }
    c.eta_label = `Road time to ${what}: about ${minutesText(m)} → reach by ${clock(now + m * 60_000)}`;
    c.eta_at = istTimestamp(new Date(now + m * 60_000));
  };

  if (step === "left_hub" || onward) {
    const hub = await hubPosition(from);
    c.away = awayFrom(hub?.pos);
    if (onward || modeOf(trip) === "cab") {
      // Cab trips and departures between deliveries go directly to the next hub.
      const to = await hubPosition(destination);
      await etaRoad(to?.pos, `${destination} hub`);
      if (to?.rough) c.note = `${destination} hub address not found; using the city centre.`;
    } else {
      const ap = await airportPosition(from);
      await etaRoad(ap?.pos, `${ap?.code ?? from} airport`);
    }
  } else if (step === "airport") {
    const [a, b] = await Promise.all([airportPosition(from), airportPosition(destination)]);
    c.away = awayFrom(a?.pos);
    if (a && b) {
      const fly = flightMinutes(kmBetween(a.pos, b.pos));
      const land = now + (AIRPORT_WAIT_MIN + fly) * 60_000;
      c.eta_label = `Flight ${a.code} → ${b.code}: about ${minutesText(fly)} → land around ${clock(land)}`;
      c.eta_at = istTimestamp(new Date(land));
    }
  } else if (step === "landed") {
    const ap = await airportPosition(destination);
    c.away = awayFrom(ap?.pos);
    const hub = await hubPosition(destination);
    await etaRoad(hub?.pos, `${destination} hub`);
    if (hub?.rough) c.note = `${destination} hub address not found; using the city centre.`;
  } else {
    const hub = await hubPosition(destination);
    c.away = awayFrom(hub?.pos);
  }
  if (!c.eta_label && ((step === "left_hub" && (modeOf(trip) === "cab" ? destination : from) === SHARED_CITY) ||
      (step === "airport" && [from, destination].includes(SHARED_CITY)) ||
      (step === "landed" && destination === SHARED_CITY))) {
    c.note = "No single ETA is available for the combined Pune and Kolhapur route.";
  }
  if (c.away !== undefined && c.away > NEAR_M) c.note = [c.note, `Photo was ${(c.away / 1000).toFixed(1)} km away from the expected place.`].filter(Boolean).join(" ");

  const ok = await addCheckIn(trip.trip_id, step, c);
  revalidatePath("/ifo-trip");
  go("/ifo-trip", ok ? { ok: "Saved." } : { error: "That step was already saved." });
}

/** IM (destination city) or Admin: count what arrived and confirm. */
export async function confirmArrival(fd: FormData) {
  const user = await requireRole();
  const allCities = allArrivalCities(user);
  if (user.viewOnly || (!allCities && user.role !== "im")) redirect("/?denied=1");
  const page = "/ifo-trips/arrivals";
  const original = await getTrip(field(fd, "id"));
  const trip = original && deliveries(original).find(tr => (tr.stop_key ?? '') === field(fd,'stop_key'));
  if (!trip || trip.cancel_at) go(page, { error: "That trip was not found or was cancelled." });
  if (!allCities) {
    const city = await imCity(user.personId ?? "");
    if (!city || !destinationMatches(city, trip!.to_city)) go(page, { error: "Only the IM of the destination city can check this trip." });
  }
  if (!trip!.checkins.arrived) go(page, { error: "The IFO hasn't reached the hub yet." });
  let got;
  try {
    got = cleanCounts((k) => fd.get(`n_${k}`) || "0");
  } catch (e) {
    return go(page, { error: (e as Error).message });
  }
  const off = mismatches(trip!.items, got);
  const note = field(fd, "note").slice(0, 1000);
  if (off.length && !note) go(page, { error: "Some counts don't match. Write a note saying what's missing.", check: trip!.trip_id });
  const check = { received: got, received_at: istTimestamp(), received_by: await whoIs(user), received_note: note, result: off.length ? "short" as const : "ok" as const };
  const ok = trip!.stop_key ? await confirmStop(trip!.trip_id,trip!.stop_key,check)
    : await updateTrip(trip!.trip_id, check, "result = '' and cancel_at = '' and stops='[]'::jsonb");
  revalidatePath('/ifo-trip');
  revalidatePath('/ifo-trips');
  revalidatePath(page);
  go(page, ok ? { ok: off.length ? `${trip!.ifo_name}: reached, items short.` : `${trip!.ifo_name}: reached, all items correct.` } : { error: "Already checked." });
}
