import type { Hub, QcBooking, Role } from "./schema";
import { buildXlsx, type Cell } from "./xlsx";
import { formatIst } from "./time";
import { durationMinutes } from "./duration";

/**
 * QC CHECKER TRACKER: one booking per FO and business visit.
 *
 *   Ops (IC login) books   →  QC prepares rigs and IM records arrival in either order → handover → issued
 *   (issuing records the rigs as sent to the FO, the normal way)  →  IM: FO clear out (cycle closed)
 *
 * Ops can edit (with a reason) or cancel until the FO reports. The IM can also mark "FO on leave".
 */

/** Who opens the tile, and who does each part. Admin can do everything. */
/** Who can open the tracker and its reports (every role, user 2026-12-16). Team tabs and saves stay team-only. */
export const QC_TRACKER_ROLES: Role[] = ["admin", "im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic"];
export const QC_TRACKER_BOOK_ROLES: Role[] = ["admin", "ic"];
export const QC_TRACKER_QC_ROLES: Role[] = ["admin", "qc"];
/** Includes FO clear out after physical handover confirmation. */
export const QC_TRACKER_IM_ROLES: Role[] = ["admin", "im"];

/**
 * Kit that goes with a booking. Ops can type each count; a blank count means `perRig` × rigs.
 * Stored in `qc_tracker.kit` as counts joined by ";" in this order (blank = default). Only append new kinds.
 */
export const KIT_PER_RIG: { key: string; name: string; perRig: number }[] = [
  { key: "pb", name: "Power bank", perRig: 2 },
  { key: "sd", name: "SD cards", perRig: 1 },
  { key: "phone", name: "Android phone", perRig: 1 },
  { key: "eth", name: "Ethernet cable", perRig: 1 },
  { key: "pbc", name: "Power bank cable", perRig: 1 },
  { key: "typec", name: "Type-C cable", perRig: 1 },
];
export const MAX_KIT_COUNT = 200;
export const SD_CARD_NOTE =
  "By default, a 512 GB SD card will be provided. If unavailable, two 256 GB SD cards will be provided instead, subject to availability.";

/** Kit counts for a booking, in KIT_PER_RIG order. */
export function kitCounts(b: Pick<QcBooking, "rigs" | "kit">): number[] {
  const rigs = Number(b.rigs) || 0;
  const saved = (b.kit ?? "").split(";");
  return KIT_PER_RIG.map((k, i) => {
    const v = saved[i]?.trim();
    return v && /^[0-9]+$/.test(v) ? Number(v) : k.perRig * rigs;
  });
}

/** Bookings made after this IST hour on the day before the FO reports (or on the day itself) are late. */
export const BOOKING_DEADLINE_HOUR = 18;
/** An FO who reports more than this many minutes after the reporting time is a late FO. */
export const LATE_FO_GRACE_MIN = 15;
/** No report this many hours after the reporting time: a no-show. */
export const NO_SHOW_AFTER_H = 3;


const IST_MS = 5.5 * 3_600_000;
const t = (v: string) => (v ? Date.parse(v) : NaN);

/** "2026-12-10T09:30" from a datetime-local input (taken as IST) → "2026-12-10T09:30:00+05:30". */
export function fromLocalInput(v: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(v.trim());
  return m ? `${m[1]}T${m[2]}:00+05:30` : "";
}
/** The other way, for prefilling an input. */
export function toLocalInput(v: string): string {
  const ms = t(v);
  return Number.isNaN(ms) ? "" : new Date(ms + IST_MS).toISOString().slice(0, 16);
}

function reportingMidnight(ms: number) {
  return Math.floor((ms + IST_MS) / 86_400_000) * 86_400_000 - IST_MS;
}

/** First IST midnight strictly after scheduled reporting, independent of server timezone. */
export function reportingCutoff(reportAt: string) {
  return reportingMidnight(t(reportAt)) + 86_400_000;
}

export function isLateBooking(createdAt: string, reportAt: string): boolean {
  const c = t(createdAt);
  const r = t(reportAt);
  if (Number.isNaN(c) || Number.isNaN(r)) return false;
  const dayStart = reportingMidnight(r);
  const deadline = dayStart - (24 - BOOKING_DEADLINE_HOUR) * 3_600_000;
  return c > deadline;
}

/**
 * Only rigs go to QC. A booking with no rigs (just power banks, SD cards, phones or cables) skips QC and goes
 * straight to the IM: it is saved already "ready", with this text as who readied it.
 */
/**
 * Who sets the rigs aside and marks them ready (requested 2026-12-16): the QC team for Bangalore bookings,
 * the IM for every other city (no QC team there). Decided by the booking's location (hub city, else name).
 */
const QC_CITY = new Set(["bangalore", "bengaluru", "blr"]);
type HubPlace = Pick<Hub, "hub_id" | "name"> & { city?: string };
export function isQcCity(hub: HubPlace | undefined): boolean {
  if (!hub) return true; // unknown location: keep it with QC, as before
  const words = [hub.city, hub.name, hub.hub_id].map((v) => (v ?? "").trim().toLowerCase());
  return words.some((w) => QC_CITY.has(w) || [...QC_CITY].some((c) => w.startsWith(`${c} `) || w.startsWith(`${c}_`) || w.startsWith(`${c}-`)));
}
/** A function telling whether a booking's rigs are prepared by the IM (not the QC team). */
export function imPreparesFor(hubs: HubPlace[]) {
  const byId = new Map(hubs.map((h) => [h.hub_id, h]));
  return (b: Pick<QcBooking, "hub">) => !isQcCity(byId.get(b.hub));
}
/** The stage name, saying "IM" instead of "QC" for bookings the IM prepares. */
export function stageLabel(st: Stage, byIm = false): string {
  if (!byIm) return STAGE_LABEL[st];
  return ({ booked: "Waiting for IM", preparing: "IM preparing", ready: "Ready with IM" } as Partial<Record<Stage, string>>)[st] ?? STAGE_LABEL[st];
}

export const needsQc = (b: Pick<QcBooking, "rigs">) => (Number(b.rigs) || 0) > 0;
export const NO_QC_BY = "Not needed (no rigs)";

export function rigList(b: QcBooking): string[] {
  return b.rig_ids ? b.rig_ids.split(";").filter(Boolean) : [];
}

export type Stage =
  | "cancelled"
  | "cleared"
  | "leave"
  | "issued"
  | "handover"
  | "waiting"
  | "no_show"
  | "ready"
  | "with_im"
  | "preparing"
  | "booked";

export function stageOf(b: QcBooking, now = Date.now()): Stage {
  if (b.cancel_at) return "cancelled";
  if (b.exit_at) return "cleared";
  if (b.leave_at) return "leave";
  if (b.issued_at) return "issued";
  if (b.hand_at) return "handover";
  if (b.reported_at) return "waiting";
  if (now - t(b.report_at) > NO_SHOW_AFTER_H * 3_600_000) return "no_show";
  if (b.ready_at) return needsQc(b) ? "ready" : "with_im";
  if (b.prep_at || b.rig_ids) return "preparing";
  return "booked";
}

/** Issued tickets remain active until clear out. No role can cancel a finished ticket. */
export function activeBooking(b: QcBooking): boolean {
  return !b.cancel_at && !b.exit_at && !b.leave_at;
}

/** Still in progress (rigs not yet with the FO, nothing closed it). */
export function isOpen(b: QcBooking): boolean {
  return activeBooking(b) && !b.issued_at;
}

/** Item-only bookings are automatically Ready without preparation. */
export function preparationStarted(b: QcBooking): boolean {
  return !!(b.prep_at || b.rig_ids || (needsQc(b) && b.ready_at));
}

/** Prioritize physical arrivals before scheduled visits, longest wait first. */
export function awaitingRigs(b: QcBooking) {
  return isOpen(b) && needsQc(b) && !!b.reported_at && !b.ready_at && !b.hand_at;
}

export function preparationOrder(a: QcBooking, b: QcBooking) {
  const first = isOpen(a) && !!a.reported_at, second = isOpen(b) && !!b.reported_at;
  return Number(second) - Number(first) ||
    (first && second ? t(a.reported_at) - t(b.reported_at) : 0) || t(a.report_at) - t(b.report_at);
}

export const STAGE_LABEL: Record<Stage, string> = {
  cancelled: "Cancelled",
  cleared: "Cleared out",
  leave: "FO on leave",
  issued: "Issued",
  handover: "Handover started",
  waiting: "FO waiting",
  no_show: "Not reported",
  ready: "Ready with QC",
  with_im: "With IM (no rigs)",
  preparing: "QC preparing",
  booked: "Waiting for QC",
};

/** Chip colour per stage. */
export const STAGE_TONE: Record<Stage, "grey" | "blue" | "green" | "amber" | "red" | "dark"> = {
  cancelled: "grey",
  cleared: "grey",
  leave: "grey",
  issued: "dark",
  handover: "blue",
  waiting: "amber",
  no_show: "red",
  ready: "green",
  with_im: "green",
  preparing: "blue",
  booked: "grey",
};

export const minutesBetween = (a: string, b: string) => {
  const d = (t(b) - t(a)) / 60_000;
  return Number.isFinite(d) ? d : NaN;
};

// Older checkouts and direct issues copied the issue time into both fields.
// They have no independent handover start, not a measured zero-second wait.
export function measuredStart(b: QcBooking) {
  return b.issued_at && !(t(b.hand_at) < t(b.issued_at)) ? "" : b.hand_at;
}

export function isLateFo(b: QcBooking): boolean {
  return !!b.reported_at && minutesBetween(b.report_at, b.reported_at) > LATE_FO_GRACE_MIN;
}

/** Late reasons from Ops are due by this IST time on the FO's reporting day. */
export const LATE_COMMENT_DUE = { hour: 14, minute: 0, label: "2:00 pm" };

/** When the late reason for this booking is due: 2:00 pm IST on its reporting day (ms). */
export function lateCommentDue(b: QcBooking): number {
  const day = new Date(Date.parse(b.report_at) + 330 * 60_000).toISOString().slice(0, 10);
  const hh = String(LATE_COMMENT_DUE.hour).padStart(2, "0");
  const mm = String(LATE_COMMENT_DUE.minute).padStart(2, "0");
  return Date.parse(`${day}T${hh}:${mm}:00+05:30`);
}

/** Comment state for a late FO: "missing" (none yet), "ontime" (saved by the due time) or "after" (saved later). */
export function lateCommentState(b: QcBooking): "missing" | "ontime" | "after" {
  if (!b.late_comment) return "missing";
  return Date.parse(b.late_comment_at) <= lateCommentDue(b) ? "ontime" : "after";
}

type FieldPerson = { person_id: string; role: string; active?: string; name: string };
export function activeFieldPerson(p?: FieldPerson): boolean {
  return !!p?.person_id && p.active !== "false" && (p.role === "fo" || p.role === "ifo");
}

export function matchesBookedOfficer(b: QcBooking, p?: FieldPerson): boolean {
  const normalize = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  return !!p && activeFieldPerson(p) && p.person_id === b.fo_id && normalize(p.name) === normalize(b.fo_name);
}

/** Count people, not visits. Never merge two linked officers by display name.
 * Older unlinked bookings can share a phone with a linked booking. Only use
 * that link when the number identifies a single officer in this selection. */
export function foAttendance(population: QcBooking[]) {
  const byPhone = new Map<string, string | null>();
  const phoneOf = (b: QcBooking) => (b.fo_phone || "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
  // Resolve legacy identities against the same population for every status.
  for (const b of population) {
    const id = b.fo_id?.trim();
    if (!id) continue;
    const phone = phoneOf(b);
    if (phone) byPhone.set(phone, byPhone.has(phone) && byPhone.get(phone) !== id ? null : id);
  }
  const identity = (b: QcBooking) => {
    const id = b.fo_id?.trim();
    const phone = phoneOf(b);
    const linked = id || byPhone.get(phone);
    if (linked) return `id:${linked}`;
    if (phone && !byPhone.has(phone)) return `phone:${phone}`;
    const name = b.fo_name?.trim().replace(/\s+/g, " ").toLowerCase();
    return name ? `name:${b.hub}:${name}` : "";
  };
  const people = new Set<string>();
  const reported = new Set<string>();
  const repeat = new Set<string>();
  for (const b of population) {
    const key = identity(b);
    if (!key) continue;
    if (people.has(key)) repeat.add(key);
    people.add(key);
    if (b.reported_at) reported.add(key);
  }
  return {
    total:people.size, reported:reported.size, repeated:repeat.size,
    // An FO who reported on any visit cannot also count as an absent person.
    neverReported: (b: QcBooking) => {
      const key = identity(b);
      return people.has(key) && !reported.has(key);
    },
    hasMultipleVisits: (b: QcBooking) => repeat.has(identity(b)),
    count: (visits: QcBooking[]) => new Set(visits.map(identity).filter(Boolean)).size,
  };
}

export function uniqueFoCount(visits: QcBooking[], population = visits) {
  return foAttendance(population).count(visits);
}

/** How many times each FO (by fo_id) reported late, across all bookings. */
export function lateCounts(rows: QcBooking[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const b of rows) if (b.fo_id && !b.cancel_at && isLateFo(b)) m.set(b.fo_id, (m.get(b.fo_id) ?? 0) + 1);
  return m;
}
/** An FO late this many times or more gets a "repeat late" alert. */
export const REPEAT_LATE_MIN = 2;
/** settings key: per FO, the late count when an Admin cleared the alert. */
export const LATE_CLEARED_KEY = "qc_late_cleared";

/** Cancel reasons offered in the dropdown ("Other" needs details). */
export const CANCEL_REASONS = ["FO did not come", "FO on leave", "Wrong booking", "Plan changed", "Other"];

export function trackerStats(rows: QcBooking[], now = Date.now(), precision: "minutes" | "seconds" = "minutes") {
  // Use fractional minutes for duration labels; keep whole minutes for legacy numeric consumers.
  const avg = (xs: number[]) => {
    const v = xs.filter((x) => Number.isFinite(x) && x >= 0);
    if (!v.length) return null;
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    return precision === "seconds" ? mean : Math.round(mean);
  };
  const live = rows.filter((b) => !b.cancel_at);
  return {
    bookings: rows.length,
    cancelled: rows.length - live.length,
    issued: live.filter((b) => b.issued_at).length,
    noShows: live.filter((b) => stageOf(b, now) === "no_show").length,
    lateFos: live.filter(isLateFo).length,
    lateBookings: live.filter((b) => b.late_booking === "yes").length,
    rigs: live.reduce((n, b) => n + (Number(b.rigs) || 0), 0),
    avgPrep: avg(live.filter((b) => b.ready_at).map((b) => minutesBetween(b.created_at, b.ready_at))),
    avgWait: avg(live.filter((b) => b.issued_at && b.reported_at).map((b) => minutesBetween(b.reported_at, b.issued_at))),
    avgHand: avg(live.filter((b) => b.issued_at && measuredStart(b)).map((b) => minutesBetween(b.hand_at, b.issued_at))),
  };
}

/** Bookings whose FO reporting time falls on these IST dates (YYYY-MM-DD, inclusive), optionally one hub. */
/** Text filters on Cycle records (and its Excel): each matches part of a name / IC number, any case. */
/**
 * The business a booking is for. Bookings made from an uploaded sheet start their note with
 * "Business: <name>" (no separate column in qc_tracker); manual bookings may leave this blank.
 */
const BUSINESS_PREFIX = "Business: ";
export function businessNote(name: string): string {
  const n = name.trim().slice(0, 120);
  return n ? `${BUSINESS_PREFIX}${n}` : "";
}
export function businessOf(b: Pick<QcBooking, "note">): string {
  const note = b.note ?? "";
  if (note.startsWith(BUSINESS_PREFIX)) {
    const name = note.slice(BUSINESS_PREFIX.length).split(" · ")[0].trim();
    return name === "—" ? "" : name;
  }
  // Uploaded before the "Business: " prefix: "<name> · road 21 min (16.6 km) + 75 min = …".
  const old = /^(.+?) · road [0-9]+ min/.exec(note);
  return old ? old[1].trim() : "";
}

type Visit = Pick<QcBooking, "fo_name" | "fo_id" | "hub" | "note" | "business_at" | "report_at">;

export function siteOf(b: Pick<QcBooking, "note">) {
  return b.note?.split(" · ").find(part => part.startsWith("Site: "))?.slice(6).trim() ?? "";
}

/** Use the business day (IST), not the departure time, which can fall on the previous day. */
export function duplicateVisit(rows: QcBooking[], next: Visit, editing?: string) {
  const norm = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  const day = (v: Visit) => toLocalInput(v.business_at || v.report_at).slice(0, 10);
  const name = norm(businessOf(next));
  const site = norm(siteOf(next));
  return rows.some(b => {
    if ((editing && b.booking_id === editing) || !isOpen(b) || b.hub !== next.hub) return false;
    if (b.fo_id && next.fo_id ? b.fo_id !== next.fo_id : norm(b.fo_name) !== norm(next.fo_name)) return false;
    if (day(b) !== day(next) || norm(businessOf(b)) !== name) return false;
    const other = norm(siteOf(b));
    return !site || !other || site === other;
  });
}

/** Road time from the hub and total (road + prep and buffer), from an uploaded booking's note: "road 21 min (16.6 km) + 75 min = 1 h 36 min". */
export function roadOf(b: Pick<QcBooking, "note">): { roadMin: number; km?: number; totalMin: number } | undefined {
  const m = /road ([0-9]+) min(?: \(([0-9.]+) km\))? \+ ([0-9]+) min/.exec(b.note ?? "");
  if (!m) return undefined;
  const roadMin = Number(m[1]);
  return { roadMin, km: m[2] ? Number(m[2]) : undefined, totalMin: roadMin + Number(m[3]) };
}
export { durationMinutes as minutesText };

/** The stored road segment also supplies numeric data for reports. Only change its display. */
export function bookingNoteText(note: string) {
  return note.replace(/ · road (\d+) min( \([\d.]+ km\))? \+ (\d+) min = ((?:\d+ h )?\d+ (?:min|m)|(?:\d+h )?\d+m \d+s)(?= · |$)/,
    (_, road, km, buffer) => {
      const travel = Number(road), extra = Number(buffer);
      return ` · road ${durationMinutes(travel)}${km ?? ""} + ${durationMinutes(extra)} = ${durationMinutes(travel + extra)}`;
    });
}

export const RECORD_TEXT_FILTERS = ["fo", "ops", "ic", "qc", "im"] as const;
export type RecordTextFilters = Partial<Record<(typeof RECORD_TEXT_FILTERS)[number], string>>;

export function filterBookings(rows: QcBooking[], f: { from: string; to: string; hub?: string; q?: string } & RecordTextFilters) {
  const lo = f.from ? Date.parse(`${f.from}T00:00:00+05:30`) : -Infinity;
  const hi = f.to ? Date.parse(`${f.to}T23:59:59.999+05:30`) : Infinity;
  const q = (f.q ?? "").trim().toLowerCase();
  const low = (v?: string) => (v ?? "").trim().toLowerCase();
  const [fo, ops, ic, qc, im] = [low(f.fo), low(f.ops), low(f.ic), low(f.qc), low(f.im)];
  const has = (text: string, part: string) => !part || text.toLowerCase().includes(part);
  return rows.filter((b) => {
    const r = t(b.report_at);
    if (!(r >= lo && r <= hi)) return false;
    if (f.hub && b.hub !== f.hub) return false;
    if (q && !`${b.fo_name} ${b.fo_phone} ${b.rig_ids} ${businessOf(b)}`.toLowerCase().includes(q)) return false;
    if (!has(`${b.fo_name} ${b.fo_phone}`, fo) || !has(b.created_by_name, ops) || !has(b.rig_ids, ic)) return false;
    if (!has(`${b.prep_by} ${b.ready_by}`, qc) || !has(`${b.reported_by} ${b.hand_by} ${b.issued_by} ${b.exit_by}`, im)) return false;
    return true;
  });
}

const when = (v: string): Cell => {
  const ms = t(v);
  return Number.isNaN(ms) ? "" : { date: new Date(ms) };
};
const mins = (a: string, b: string): Cell => {
  const m = minutesBetween(a, b);
  return Number.isFinite(m) && a && b ? Math.round(m) : "";
};
const intervalLabel = (a: string, b: string) => a && b ? durationMinutes(minutesBetween(a, b)) : "—";

export function bookingSheet(sorted: QcBooking[], hubs: Hub[], now: number) {
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const header = [
    "Booking", "Status", "Business", "Road (min)", "Road (km)", "Total time (min)", "FO", "FO phone", "Location", "Rigs", "Rig IDs", "Reporting time", "Business start",
    "Booked at", "Booked by (Ops)", "Late booking", "QC prepared at", "Prepared by", "Ready at", "Ready by",
    "FO reported at", "Reported by", "Late FO", "Handover started", "Handover by", "Issued at", "Issued by",
    "Physical handover confirmed at", "Confirmed by", "Cleared out at", "Cleared by", "FO on leave", "Cancelled at", "Cancelled by", "Cancel reason",
    "IC late comment", "Comment by", "Comment at",
    "Edits", "Last edit reason", "Note",
    ...KIT_PER_RIG.map((k) => k.name),
    "Booked → ready (min)", "FO wait: reported → issued (min)", "Handover → issued (min)",
    "Road duration", "Total duration", "Booked → ready", "FO wait: reported → issued", "Handover → issued",
  ];
  const data: Cell[][] = sorted.map((b) => [
    b.booking_id, STAGE_LABEL[stageOf(b, now)], businessOf(b), roadOf(b)?.roadMin ?? "", roadOf(b)?.km ?? "", roadOf(b)?.totalMin ?? "", b.fo_name, b.fo_phone, hubName.get(b.hub) ?? b.hub, Number(b.rigs) || 0,
    rigList(b).join(", "), when(b.report_at), when(b.business_at),
    when(b.created_at), b.created_by_name, b.late_booking === "yes" ? "Yes" : "", when(b.prep_at), b.prep_by, when(b.ready_at), b.ready_by,
    when(b.reported_at), b.reported_by, isLateFo(b) ? "Yes" : "", when(b.hand_at), b.hand_by, when(b.issued_at), b.issued_by,
    when(b.confirmed_at), b.confirmed_by, when(b.exit_at), b.exit_by, b.leave_at ? formatIst(b.leave_at) : "", when(b.cancel_at), b.cancel_by, b.cancel_reason,
    b.late_comment, b.late_comment_by, when(b.late_comment_at),
    Number(b.edit_count) || 0, b.edit_reason, b.note,
    ...kitCounts(b),
    mins(b.created_at, b.ready_at), mins(b.reported_at, b.issued_at), mins(measuredStart(b), b.issued_at),
    durationMinutes(roadOf(b)?.roadMin ?? null), durationMinutes(roadOf(b)?.totalMin ?? null),
    intervalLabel(b.created_at, b.ready_at), intervalLabel(b.reported_at, b.issued_at), intervalLabel(measuredStart(b), b.issued_at),
  ]);
  return { name: "Bookings", header, rows: data };
}

export function buildTrackerXlsx(rows: QcBooking[], hubs: Hub[], label: string): Buffer {
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const now = Date.now();
  const sorted = [...rows].sort((a, b) => t(a.report_at) - t(b.report_at));
  const s = trackerStats(rows, now, "seconds");
  // Retain the original numeric columns for existing spreadsheets that use them in formulas.
  const averageRow = (label: string, value: number | null): Cell[] =>
    [label, value === null ? "" : Math.round(value), durationMinutes(value)];
  const summary: Cell[][] = [
    [label, ""],
    ["Bookings", s.bookings],
    ["Rigs booked", s.rigs],
    ["Issued", s.issued],
    ["Cancelled", s.cancelled],
    ["Not reported (no-shows)", s.noShows],
    ["Late FOs", s.lateFos],
    ["Late bookings (after deadline)", s.lateBookings],
    averageRow("Avg booked → ready (min)", s.avgPrep),
    averageRow("Avg FO wait, reported → issued (min)", s.avgWait),
    averageRow("Avg handover → issued (min)", s.avgHand),
  ];
  const late = sorted.filter((b) => !b.cancel_at && isLateFo(b));
  return buildXlsx([
    { name: "Summary", header: ["What", "Value", "Duration"], rows: summary },
    bookingSheet(sorted,hubs,now),
    {
      name: "Late FOs",
      header: ["Business", "FO", "FO phone", "Location", "Reporting time", "Reported at", "Minutes late", "Booked by (Ops)", "Late by"],
      rows: late.map((b) => [businessOf(b), b.fo_name, b.fo_phone, hubName.get(b.hub) ?? b.hub, when(b.report_at), when(b.reported_at), mins(b.report_at, b.reported_at), b.created_by_name, intervalLabel(b.report_at, b.reported_at)]),
    },
  ]);
}
