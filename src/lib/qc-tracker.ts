import type { Hub, QcBooking, Role } from "./schema";
import { buildXlsx, type Cell } from "./xlsx";
import { formatIst } from "./time";

/**
 * QC CHECKER TRACKER: one booking per FO who needs rigs.
 *
 *   Ops (IC login) books   →  QC enters rig IDs and marks ready  →  IM: FO reported → handover → issued
 *   (issuing records the rigs as sent to the FO, the normal way)  →  IM: FO clear out (cycle closed)
 *
 * Ops can edit (with a reason) or cancel until the FO reports. The IM can also mark "FO on leave".
 */

/** Who opens the tile, and who does each part. Admin can do everything. */
export const QC_TRACKER_ROLES: Role[] = ["admin", "ic", "qc", "im"];
export const QC_TRACKER_BOOK_ROLES: Role[] = ["admin", "ic"];
export const QC_TRACKER_QC_ROLES: Role[] = ["admin", "qc"];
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
export const MAX_RIGS_PER_BOOKING = 20;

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

export function isLateBooking(createdAt: string, reportAt: string): boolean {
  const c = t(createdAt);
  const r = t(reportAt);
  if (Number.isNaN(c) || Number.isNaN(r)) return false;
  const dayStart = Math.floor((r + IST_MS) / 86_400_000) * 86_400_000 - IST_MS; // IST midnight of reporting day
  const deadline = dayStart - (24 - BOOKING_DEADLINE_HOUR) * 3_600_000;
  return c > deadline;
}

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
  if (b.ready_at) return "ready";
  if (b.rig_ids) return "preparing";
  return "booked";
}

/** Still in progress (rigs not yet with the FO, nothing closed it). */
export function isOpen(b: QcBooking): boolean {
  return !b.cancel_at && !b.exit_at && !b.leave_at && !b.issued_at;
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
  preparing: "blue",
  booked: "grey",
};

export const minutesBetween = (a: string, b: string) => {
  const d = (t(b) - t(a)) / 60_000;
  return Number.isFinite(d) ? d : NaN;
};

export function isLateFo(b: QcBooking): boolean {
  return !!b.reported_at && minutesBetween(b.report_at, b.reported_at) > LATE_FO_GRACE_MIN;
}

const avg = (xs: number[]) => {
  const v = xs.filter((x) => Number.isFinite(x) && x >= 0);
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
};

export function trackerStats(rows: QcBooking[], now = Date.now()) {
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
    avgHand: avg(live.filter((b) => b.issued_at && b.hand_at).map((b) => minutesBetween(b.hand_at, b.issued_at))),
  };
}

/** Bookings whose FO reporting time falls on these IST dates (YYYY-MM-DD, inclusive), optionally one hub. */
export function filterBookings(rows: QcBooking[], f: { from: string; to: string; hub?: string; q?: string }) {
  const lo = f.from ? Date.parse(`${f.from}T00:00:00+05:30`) : -Infinity;
  const hi = f.to ? Date.parse(`${f.to}T23:59:59+05:30`) : Infinity;
  const q = (f.q ?? "").trim().toLowerCase();
  return rows.filter((b) => {
    const r = t(b.report_at);
    if (!(r >= lo && r <= hi)) return false;
    if (f.hub && b.hub !== f.hub) return false;
    if (q && !`${b.fo_name} ${b.fo_phone} ${b.rig_ids}`.toLowerCase().includes(q)) return false;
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

export function buildTrackerXlsx(rows: QcBooking[], hubs: Hub[], label: string): Buffer {
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const now = Date.now();
  const sorted = [...rows].sort((a, b) => t(a.report_at) - t(b.report_at));
  const header = [
    "Booking", "Status", "FO", "FO phone", "Location", "Rigs", "Rig IDs", "Reporting time", "Business start",
    "Booked at", "Booked by (Ops)", "Late booking", "QC prepared at", "Prepared by", "Ready at", "Ready by",
    "FO reported at", "Reported by", "Late FO", "Handover started", "Handover by", "Issued at", "Issued by",
    "Cleared out at", "Cleared by", "FO on leave", "Cancelled at", "Cancelled by", "Cancel reason",
    "Edits", "Last edit reason", "Note",
    ...KIT_PER_RIG.map((k) => k.name),
    "Booked → ready (min)", "FO wait: reported → issued (min)", "Handover → issued (min)",
  ];
  const data: Cell[][] = sorted.map((b) => [
    b.booking_id, STAGE_LABEL[stageOf(b, now)], b.fo_name, b.fo_phone, hubName.get(b.hub) ?? b.hub, Number(b.rigs) || 0,
    rigList(b).join(", "), when(b.report_at), when(b.business_at),
    when(b.created_at), b.created_by_name, b.late_booking === "yes" ? "Yes" : "", when(b.prep_at), b.prep_by, when(b.ready_at), b.ready_by,
    when(b.reported_at), b.reported_by, isLateFo(b) ? "Yes" : "", when(b.hand_at), b.hand_by, when(b.issued_at), b.issued_by,
    when(b.exit_at), b.exit_by, b.leave_at ? formatIst(b.leave_at) : "", when(b.cancel_at), b.cancel_by, b.cancel_reason,
    Number(b.edit_count) || 0, b.edit_reason, b.note,
    ...kitCounts(b),
    mins(b.created_at, b.ready_at), mins(b.reported_at, b.issued_at), mins(b.hand_at, b.issued_at),
  ]);
  const s = trackerStats(rows, now);
  const summary: Cell[][] = [
    [label, ""],
    ["Bookings", s.bookings],
    ["Rigs booked", s.rigs],
    ["Issued", s.issued],
    ["Cancelled", s.cancelled],
    ["Not reported (no-shows)", s.noShows],
    ["Late FOs", s.lateFos],
    ["Late bookings (after deadline)", s.lateBookings],
    ["Avg booked → ready (min)", s.avgPrep ?? ""],
    ["Avg FO wait, reported → issued (min)", s.avgWait ?? ""],
    ["Avg handover → issued (min)", s.avgHand ?? ""],
  ];
  const late = sorted.filter((b) => !b.cancel_at && isLateFo(b));
  return buildXlsx([
    { name: "Summary", header: ["What", "Value"], rows: summary },
    { name: "Bookings", header, rows: data },
    {
      name: "Late FOs",
      header: ["FO", "FO phone", "Location", "Reporting time", "Reported at", "Minutes late", "Booked by (Ops)"],
      rows: late.map((b) => [b.fo_name, b.fo_phone, hubName.get(b.hub) ?? b.hub, when(b.report_at), when(b.reported_at), mins(b.report_at, b.reported_at), b.created_by_name]),
    },
  ]);
}
