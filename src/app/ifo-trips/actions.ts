"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { displayName } from "@/lib/actors";
import { sameCity } from "@/lib/booking-sheet";
import { requireRole } from "@/lib/authz";
import {
  AIRPORT_WAIT_MIN,
  NEAR_M,
  PHOTO_STEPS,
  canManageIfoTrips,
  cleanCounts,
  flightMinutes,
  kmBetween,
  mismatches,
  minutesText,
  nextStep,
  type CheckIn,
  type PhotoStep,
} from "@/lib/ifo-trip";
import { addCheckIn, airportPosition, getTrip, hubPosition, insertTrip, roadMinutes, updateTrip } from "@/lib/ifo-trip-store";
import { saveOneFile } from "@/lib/report-files";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { imCity } from "./city";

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
async function requireIfoDesk() {
  const user = await requireRole();
  if (!canManageIfoTrips(user)) redirect("/?denied=1");
  return user;
}

/** IFO DESK: a new trip for an IFO with fixed item counts. */
export async function createTrip(fd: FormData) {
  const user = await requireIfoDesk();
  const page = "/ifo-trips";
  const people = await getStore().list("people");
  const ifo = people.find((p) => p.person_id === field(fd, "ifo") && p.role === "ifo" && p.active !== "false");
  if (!ifo) go(page, { error: "Pick the IFO." });
  const from = field(fd, "from");
  const to = field(fd, "to");
  const date = field(fd, "date");
  const time = field(fd, "time");
  if (!from || !to) go(page, { error: "Pick both cities." });
  if (from.toLowerCase() === to.toLowerCase()) go(page, { error: "The two cities must be different." });
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) go(page, { error: "Pick the travel date." });
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) go(page, { error: "Pick the timing." });
  let items;
  try {
    items = cleanCounts((k) => fd.get(`n_${k}`));
  } catch (e) {
    return go(page, { error: (e as Error).message });
  }
  if (!Object.keys(items).length) go(page, { error: "Enter how many of at least one item." });
  await insertTrip({
    ifo_id: ifo!.person_id,
    ifo_name: ifo!.name,
    from_city: from,
    to_city: to,
    travel_date: date,
    travel_time: time,
    items,
    created_at: istTimestamp(),
    created_by: await whoIs(user),
  });
  revalidatePath(page);
  go(page, { ok: `Trip created for ${ifo!.name}.` });
}

/** IFO DESK: cancel a trip that hasn't been checked by the IM. */
export async function cancelTrip(fd: FormData) {
  const user = await requireIfoDesk();
  const ok = await updateTrip(field(fd, "id"), { cancel_at: istTimestamp(), cancel_by: await whoIs(user) }, "cancel_at = '' and result = ''");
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

/** IFO, step 1: the flight receipt, PDF only. */
export async function uploadReceipt(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  const file = fd.get("file");
  if (!(file instanceof File) || !file.size) go("/ifo-trip", { error: "Choose the receipt PDF." });
  let saved;
  try {
    saved = await saveOneFile(file as File, "pdf", user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }
  await updateTrip(trip.trip_id, { receipt: saved.url, receipt_name: saved.name, receipt_at: istTimestamp() }, "receipt = ''");
  revalidatePath("/ifo-trip");
  go("/ifo-trip", { ok: "Receipt uploaded." });
}

/** IFO, steps 2–5: a photo with the phone's location; works out how far off the place is and the next ETA. */
export async function checkIn(fd: FormData) {
  const { user, trip } = await ownTrip(field(fd, "id"));
  const step = field(fd, "step") as PhotoStep;
  if (!PHOTO_STEPS.includes(step) || nextStep(trip) !== step) go("/ifo-trip", { error: "Do the steps in order. Refresh the page." });
  const lat = Number(field(fd, "lat"));
  const lng = Number(field(fd, "lng"));
  if (!field(fd, "lat") || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    go("/ifo-trip", { error: "Your location was not found. Allow location for this site, then try again." });
  const photo = fd.get("photo");
  if (!(photo instanceof File) || !photo.size) go("/ifo-trip", { error: "Take a photo first." });
  let saved;
  try {
    saved = await saveOneFile(photo as File, "image", user.email ?? "");
  } catch (e) {
    return go("/ifo-trip", { error: (e as Error).message });
  }

  const here: [number, number] = [lat, lng];
  const now = Date.now();
  const c: CheckIn = { at: istTimestamp(), lat, lng, photo: saved.url };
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

  if (step === "left_hub") {
    const hub = await hubPosition(trip.from_city);
    c.away = awayFrom(hub?.pos);
    const ap = await airportPosition(trip.from_city);
    await etaRoad(ap?.pos, `${ap?.code ?? trip.from_city} airport`);
  } else if (step === "airport") {
    const [a, b] = await Promise.all([airportPosition(trip.from_city), airportPosition(trip.to_city)]);
    c.away = awayFrom(a?.pos);
    if (a && b) {
      const fly = flightMinutes(kmBetween(a.pos, b.pos));
      const land = now + (AIRPORT_WAIT_MIN + fly) * 60_000;
      c.eta_label = `Flight ${a.code} → ${b.code}: about ${minutesText(fly)} → land around ${clock(land)}`;
      c.eta_at = istTimestamp(new Date(land));
    }
  } else if (step === "landed") {
    const ap = await airportPosition(trip.to_city);
    c.away = awayFrom(ap?.pos);
    const hub = await hubPosition(trip.to_city);
    await etaRoad(hub?.pos, `${trip.to_city} hub`);
    if (hub?.rough) c.note = `${trip.to_city} hub address not found; using the city centre.`;
  } else {
    const hub = await hubPosition(trip.to_city);
    c.away = awayFrom(hub?.pos);
  }
  if (c.away !== undefined && c.away > NEAR_M) c.note = [c.note, `Photo was ${(c.away / 1000).toFixed(1)} km away from the expected place.`].filter(Boolean).join(" ");

  const ok = await addCheckIn(trip.trip_id, step, c);
  revalidatePath("/ifo-trip");
  go("/ifo-trip", ok ? { ok: "Saved." } : { error: "That step was already saved." });
}

/** IM (destination city) or Admin: count what arrived and confirm. */
export async function confirmArrival(fd: FormData) {
  const user = await requireRole("im", "admin");
  const page = "/ifo-trips/arrivals";
  const trip = await getTrip(field(fd, "id"));
  if (!trip || trip.cancel_at) go(page, { error: "That trip was not found or was cancelled." });
  if (user.role === "im") {
    const city = await imCity(user.personId ?? "");
    if (!city || !sameCity(city, trip!.to_city)) go(page, { error: "Only the IM of the destination city can check this trip." });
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
  const ok = await updateTrip(
    trip!.trip_id,
    { received: got, received_at: istTimestamp(), received_by: await whoIs(user), received_note: note, result: off.length ? "short" : "ok" },
    "result = '' and cancel_at = ''",
  );
  revalidatePath(page);
  go(page, ok ? { ok: off.length ? `${trip!.ifo_name}: reached, items short.` : `${trip!.ifo_name}: reached, all items correct.` } : { error: "Already checked." });
}
