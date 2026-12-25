"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { planSend, type HandoverPlan } from "@/lib/handover";
import { newId } from "@/lib/new-id";
import {
  KIT_PER_RIG,
  MAX_KIT_COUNT,
  MAX_RIGS_PER_BOOKING,
  QC_TRACKER_BOOK_ROLES,
  QC_TRACKER_TEAM_ROLES,
  QC_TRACKER_IM_ROLES,
  QC_TRACKER_QC_ROLES,
  fromLocalInput,
  isLateBooking,
  isOpen,
  kitCounts,
  LATE_CLEARED_KEY,
  lateCounts,
  NO_QC_BY,
  needsQc,
  rigList,
  businessNote,
  duplicateVisit,
  isQcCity,
} from "@/lib/qc-tracker";
import { archiveReceipt } from "@/lib/receipt-archive";
import type { QcBooking } from "@/lib/schema";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { run, siteUrl } from "../handover/actions";
import {
  sheetPicks,
  MAX_SHEET_ROWS,
  PREP_AND_BUFFER_MIN,
  durationText,
  hubForCity,
  columnOf,
  icNames,
  istLocal,
  istMs,
  parseClock,
  parseDay,
  readSheetRows,
  sameCity,
  splitRigs,
  type BookResult,
  type PreviewResult,
  type PreviewRow,
} from "@/lib/booking-sheet";
import { parseTable } from "@/lib/csv";
import { readHubSheet, parseLatLng } from "@/lib/hub-sheet";
import { locate, mapLimit, placeOf, roadTimes, type Place } from "@/lib/route-time";
import { MAP_PINS } from "@/lib/hub-pins";
import { readXlsx } from "@/lib/xlsx-read";

const PAGE = "/qc-tracker";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const back = (view: string, q: Record<string, string>): never => redirect(`${PAGE}?${new URLSearchParams({ view, ...q })}`);

type User = Awaited<ReturnType<typeof requireRole>>;

async function whoIs(user: User) {
  const people = await getStore().list("people");
  return displayName(people, user.personId ?? "") || user.name || user.email || "";
}

async function loadBooking(view: string, id: string) {
  const all = await getStore().list("qc_tracker");
  const b = all.find((r) => r.booking_id === id);
  if (!b) back(view, { error: "That booking was not found. Refresh the page." });
  return { b: b!, all };
}

async function save(row: QcBooking) {
  await getStore().upsert("qc_tracker", [{ ...row, updated_at: istTimestamp() }]);
  revalidatePath(PAGE);
}

// QC and IM may now update the same booking at once. Since the store writes whole
// rows, serialize their read/modify/write cycles per booking on this single server.
const bookingUpdates = new Map<string, Promise<void>>();
async function updateOne(fd: FormData, action: (data: FormData) => Promise<void>) {
  const id = field(fd, "id");
  const prior = bookingUpdates.get(id) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  bookingUpdates.set(id, turn);
  await prior;
  try {
    await action(fd);
  } finally {
    release();
    if (bookingUpdates.get(id) === turn) bookingUpdates.delete(id);
  }
}

/* ---------------- Ops (IC login): book, edit, cancel ---------------- */

type Fail = (error: string) => never;

/** A typed time must be later than now; an edit may keep the time it already had. */
function futureTime(fail: Fail, label: string, v: string, kept?: string) {
  if (!v || v === kept) return;
  if (Date.parse(v) <= Date.now()) fail(`${label} must be later than the current time.`);
}

async function bookingFields(fd: FormData, view: string, was?: QcBooking, fail: Fail = (error) => back(view, { error }), sheetName = "") {
  const store = getStore();
  const [people, hubs] = await Promise.all([store.list("people"), store.list("hubs")]);
  const fo = sheetName ? { person_id: "", name: sheetName, mobile: "" } : people.find((p) => p.person_id === field(fd, "fo") && p.active !== "false" && (p.role === "fo" || p.role === "ifo"));
  if (!fo) fail("Choose the FO. Not on the list? Add them in Manage people first.");
  const hub = hubs.find((h) => h.hub_id === field(fd, "hub") && h.active !== "false");
  if (!hub) fail("Choose the location.");
  const report_at = fromLocalInput(field(fd, "report_at"));
  if (!report_at) fail("Enter the FO reporting date and time (HH:mm).");
  futureTime(fail, "FO reporting time", report_at, was?.report_at);
  const businessRaw = field(fd, "business_at");
  const business_at = fromLocalInput(businessRaw);
  if (businessRaw && !business_at) fail("Enter the business start date and time (HH:mm), or leave both blank.");
  futureTime(fail, "Business start time", business_at, was?.business_at);
  const rigs = Number(field(fd, "rigs"));
  if (!Number.isInteger(rigs) || rigs < 0 || rigs > MAX_RIGS_PER_BOOKING) {
    fail(`Number of rigs must be 0 to ${MAX_RIGS_PER_BOOKING}.`);
  }
  const kit = KIT_PER_RIG.map((k) => {
    const v = field(fd, `kit_${k.key}`);
    if (!v) return "";
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > MAX_KIT_COUNT) fail(`${k.name} must be a whole number from 0 to ${MAX_KIT_COUNT}.`);
    return String(n);
  });
  if (rigs === 0 && kitCounts({ rigs: "0", kit: kit.join(";") }).every((n) => n === 0)) {
    fail("Book at least one rig or one other item.");
  }
  return {
    kit: kit.join(";"),
    hub: hub!.hub_id,
    fo_id: fo!.person_id,
    fo_name: fo!.name,
    fo_phone: fo!.mobile ?? "",
    rigs: String(rigs),
    note: [businessNote(field(fd, "business")), field(fd, "note")].filter(Boolean).join(" · ").slice(0, 500),
    report_at,
    business_at,
  };
}

type Fields = Awaited<ReturnType<typeof bookingFields>>;

/** A new booking row (rig-less bookings skip QC and go straight to the IM). */
function newRow(f: Fields, by: { email: string; name: string }): QcBooking {
  const now = istTimestamp();
  const empty = Object.fromEntries(
    ["rig_ids", "prep_at", "prep_by", "ready_at", "ready_by", "reported_at", "reported_by", "hand_at", "hand_by", "issued_at",
      "issued_by", "issue_batch", "exit_at", "exit_by", "leave_at", "leave_by", "cancel_at", "cancel_by", "cancel_reason",
      "edit_reason", "edit_at", "late_comment", "late_comment_at", "late_comment_by"].map((k) => [k, ""]),
  );
  return {
    ...empty,
    ...f,
    booking_id: newId("qb"),
    ...(needsQc(f) ? {} : { ready_at: now, ready_by: NO_QC_BY }),
    late_booking: isLateBooking(now, f.report_at) ? "yes" : "",
    created_at: now,
    created_by: by.email,
    created_by_name: by.name,
    edit_count: "0",
    updated_at: now,
  } as QcBooking;
}

export async function createBooking(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const f = await bookingFields(fd, "ops");
  const all = await getStore().list("qc_tracker");
  if (duplicateVisit(all, f)) {
    back("ops", { error: `${f.fo_name} already has an open booking for this business location and day. Edit that one instead.` });
  }
  await getStore().appendRows("qc_tracker", [newRow(f, { email: (user.email ?? "").toLowerCase(), name: await whoIs(user) })]);
  revalidatePath(PAGE);
  back("ops", {
    ok: needsQc(f)
      ? `Booked ${f.rigs} rig${f.rigs === "1" ? "" : "s"} for ${f.fo_name}. QC can see it now; the other items go to the IM.`
      : `Booked items for ${f.fo_name}. No rigs, so it went straight to the IM.`,
  });
}

class RowError extends Error {}

/**
 * Bulk booking: rows sent as fo_<n>, hub_<n>, rigs_<n>, report_at_<n>, note_<n>, kit_<key>_<n>. Each row is
 * checked the same way as a single booking (0 rigs → straight to the IM); good rows are saved, and the message
 * lists the rows that failed and why.
 */
export async function createBulkBookings(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const count = Math.min(50, Number(field(fd, "rows")) || 0);
  const all = await getStore().list("qc_tracker");
  const by = { email: (user.email ?? "").toLowerCase(), name: await whoIs(user) };
  const made: QcBooking[] = [];
  const failed: string[] = [];
  let n = 0;
  for (let i = 0; i < count; i++) {
    if (!field(fd, `fo_${i}`) && !field(fd, `report_at_${i}`)) continue; // empty row
    n++;
    const one = new FormData();
    for (const k of ["fo", "hub", "rigs", "report_at", "business", "note"]) one.set(k, field(fd, `${k}_${i}`));
    for (const k of KIT_PER_RIG) one.set(`kit_${k.key}`, field(fd, `kit_${k.key}_${i}`));
    try {
      const f = await bookingFields(one, "ops", undefined, (error) => { throw new RowError(error); });
      if (duplicateVisit(all, f) || duplicateVisit(made, f)) throw new RowError(`${f.fo_name} already has an open booking for this business location and day`);
      made.push(newRow(f, by));
    } catch (e) {
      if (!(e instanceof RowError)) throw e;
      failed.push(`Row ${n}: ${e.message.replace(/\.$/, "")}`);
    }
  }
  if (!n) back("ops", { mode: "bulk", error: "Fill in at least one row." });
  if (made.length) {
    await getStore().appendRows("qc_tracker", made);
    revalidatePath(PAGE);
  }
  const ok = `Created ${made.length} of ${n} booking${n === 1 ? "" : "s"}.`;
  back("ops", failed.length ? { mode: "bulk", error: `${ok} Not created: ${failed.join("; ")}.` } : { ok });
}

export async function editBooking(fd: FormData) {
  return updateOne(fd, editBookingLocked);
}

async function editBookingLocked(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const { b } = await loadBooking("fo", field(fd, "id"));
  if (b.cancel_at || b.reported_at || b.leave_at) back("ops", { error: "This booking can't be edited any more: the FO has reported, or it was closed." });
  const reason = field(fd, "reason").slice(0, 300);
  const f = await bookingFields(fd, "ops", b);
  if (duplicateVisit(await getStore().list("qc_tracker"), f, b.booking_id)) {
    back("ops", { error: `${f.fo_name} already has an open booking for this business location and day.` });
  }
  // Save only when something really changed.
  const same = (k: keyof typeof f) => (f[k] ?? "") === (b[k] ?? "");
  const kitSame = kitCounts(f).join(";") === kitCounts(b).join(";");
  if (kitSame && (["fo_id", "hub", "rigs", "note", "report_at", "business_at"] as const).every(same)) {
    back("ops", { ok: `Nothing changed for ${b.fo_name}, so nothing was saved.` });
  }
  if (!reason) back("ops", { error: "Give a reason for the edit." });
  const clearQc = { rig_ids: "", prep_at: "", prep_by: "", ready_at: "", ready_by: "" };
  // No rigs now: straight to the IM. Rigs added to a no-rig booking, or a different number than QC set
  // aside: QC has to prepare again.
  const qc = !needsQc(f)
    ? { ...clearQc, ready_at: needsQc(b) || !b.ready_at ? istTimestamp() : b.ready_at, ready_by: NO_QC_BY }
    : !needsQc(b) || (Number(f.rigs) !== rigList(b).length && !!b.rig_ids)
      ? clearQc
      : {};
  const rigsChanged = needsQc(f) && Object.keys(qc).length > 0;
  await save({
    ...b,
    ...f,
    ...qc,
    edit_count: String((Number(b.edit_count) || 0) + 1),
    edit_reason: `${reason} (${await whoIs(user)})`,
    edit_at: istTimestamp(),
  });
  back("ops", { ok: `Booking for ${f.fo_name} updated.${rigsChanged ? " The number of rigs changed, so QC must prepare it again." : ""}` });
}

/** Reason from the dropdown (plus details); "Other" needs the details. */
function cancelReason(fd: FormData, view: string, q: Record<string, string> = {}): string {
  const pick = field(fd, "reason_pick");
  const text = field(fd, "reason_text");
  if (!pick) back(view, { ...q, error: "Choose a reason for cancelling." });
  if (pick === "Other" && !text) back(view, { ...q, error: "Write the reason when you choose Other." });
  return (pick === "Other" ? text : text ? `${pick}: ${text}` : pick).slice(0, 300);
}

export async function cancelBooking(fd: FormData) {
  return updateOne(fd, cancelBookingLocked);
}

async function cancelBookingLocked(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const { b } = await loadBooking("ops", field(fd, "id"));
  if (!isOpen(b) || b.reported_at) back("ops", { error: "This booking can't be cancelled: the FO has reported, or it was already closed." });
  const reason = cancelReason(fd, "ops");
  await save({ ...b, cancel_at: istTimestamp(), cancel_by: await whoIs(user), cancel_reason: reason });
  back("ops", { ok: `Booking for ${b.fo_name} cancelled.` });
}

/** IM (and Admin): cancel any booking before FO clear out. */
export async function imCancel(fd: FormData) {
  return updateOne(fd, imCancelLocked);
}

async function imCancelLocked(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  const { b } = await loadBooking("im", field(fd, "id"));
  if (b.cancel_at || b.exit_at) back("im", { error: "This booking is already closed." });
  if (!b.ready_at) back("im", { error: "The rigs are not marked ready yet. Set them aside and mark ready first." });
  const reason = cancelReason(fd, "im");
  await save({ ...b, cancel_at: istTimestamp(), cancel_by: await whoIs(user), cancel_reason: reason });
  back("im", {
    ok: b.issued_at
      ? `Booking for ${b.fo_name} cancelled. The rigs are still recorded as with the FO: take them back on Receive items.`
      : `Booking for ${b.fo_name} cancelled. Its rigs are free again.`,
  });
}

/** Admin: cancel every ticked booking (from Records) with one reason. */
export async function cancelSelected(fd: FormData) {
  const user = await requireRole("admin");
  const ids = fd.getAll("ids").map((v) => String(v)).filter(Boolean);
  const keep = Object.fromEntries(["from", "to", "hub", "q", "fo", "ops", "ic", "qc", "im"].map((k) => [k, field(fd, k)]).filter(([, v]) => v));
  if (!ids.length) back("records", { ...keep, error: "Tick at least one booking." });
  const reason = cancelReason(fd, "records", keep);
  const all = await getStore().list("qc_tracker");
  const now = istTimestamp();
  const name = await whoIs(user);
  const done: QcBooking[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    const b = all.find((r) => r.booking_id === id);
    if (!b) failed.push(`${id}: not found`);
    else if (b.cancel_at || b.exit_at) failed.push(`${b.fo_name}: already closed`);
    else done.push({ ...b, cancel_at: now, cancel_by: name, cancel_reason: reason, updated_at: now });
  }
  if (done.length) {
    await getStore().upsert("qc_tracker", done);
    revalidatePath(PAGE);
  }
  const ok = `Cancelled ${done.length} booking${done.length === 1 ? "" : "s"}.`;
  back("records", failed.length ? { ...keep, error: `${ok} Not cancelled: ${failed.join("; ")}.` } : { ...keep, ok });
}

/** Repeat-late FO alerts: Admin hides them for everyone until that FO's late count goes up again. */
export async function clearLateAlerts(fd: FormData) {
  const user = await requireRole("admin");
  const view = field(fd, "view") || "ops";
  const store = getStore();
  const [settings, all] = await Promise.all([store.list("settings"), store.list("qc_tracker")]);
  let cleared: Record<string, number> = {};
  try { cleared = JSON.parse(settings.find((r) => r.key === LATE_CLEARED_KEY)?.value || "{}"); } catch { cleared = {}; }
  const counts = lateCounts(all);
  const only = field(fd, "fo");
  for (const [fo, n] of counts) if (!only || fo === only) cleared[fo] = n;
  const row = { key: LATE_CLEARED_KEY, value: JSON.stringify(cleared), updated_at: istTimestamp(), updated_by: (user.email ?? "").toLowerCase(), updated_by_name: await whoIs(user) };
  try {
    await store.upsert("settings", [row]);
  } catch {
    await store.init();
    await store.upsert("settings", [row]);
  }
  revalidatePath(PAGE);
  back(view, { ok: only ? "Late alert cleared." : "All late alerts cleared." });
}

/** Ops (IC) or Admin writes why an FO was late or didn't report. Once saved it is locked (no edits). */
export async function saveLateComment(fd: FormData) {
  return updateOne(fd, saveLateCommentLocked);
}

async function saveLateCommentLocked(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  // Back to the FO analytics page with its filters (keep = its query string, without ok/error).
  const keep = Object.fromEntries([...new URLSearchParams(field(fd, "keep"))].filter(([k]) => !["view", "ok", "error"].includes(k)));
  const back2 = (q: Record<string, string>): never => back("fo", { ...keep, ...q });
  const comment = field(fd, "comment").replace(/\s+/g, " ");
  if (comment.length < 3) back2({ error: "Write the reason the FO was late (at least 3 characters)." });
  if (comment.length > 500) back2({ error: "Keep the late reason under 500 characters." });
  const { b } = await loadBooking("ops", field(fd, "id"));
  const late = b.reported_at ? Date.parse(b.reported_at) > Date.parse(b.report_at) : Date.parse(b.report_at) < Date.now();
  if (b.cancel_at || !late) back2({ error: "That FO is not late." });
  if (b.late_comment) back2({ error: `A late reason for ${b.fo_name} was already saved by ${b.late_comment_by}. It can't be changed.` });
  await save({ ...b, late_comment: comment, late_comment_at: istTimestamp(), late_comment_by: await whoIs(user) });
  back2({ ok: `Late reason saved for ${b.fo_name}.` });
}

/* ---------------- QC: rig IDs, ready, pull back ---------------- */

/**
 * Who prepares this booking's rigs: the QC team for Bangalore, the IM for other cities (see isQcCity).
 * Admins can do either. Returns the page to go back to ("qc" or "im").
 */
async function preparer(fd: FormData) {
  const user = await requireRole(...new Set([...QC_TRACKER_QC_ROLES, ...QC_TRACKER_IM_ROLES]));
  const from = field(fd, "from") === "im" ? "im" : "qc";
  const { b, all } = await loadBooking(from, field(fd, "id"));
  const hubs = await getStore().list("hubs");
  const qcCity = isQcCity(hubs.find((h) => h.hub_id === b.hub));
  const v = qcCity ? "qc" : "im";
  if (user.role !== "admin" && user.role !== (qcCity ? "qc" : "im")) {
    back(from, { error: qcCity ? "Bangalore bookings are prepared by the QC team." : "Bookings outside Bangalore are prepared by the IM." });
  }
  return { user, b, all, v };
}

/** QC starts preparing a booking: this unlocks the rig ID boxes and "Mark ready". */
export async function startPrep(fd: FormData) {
  return updateOne(fd, startPrepLocked);
}

async function startPrepLocked(fd: FormData) {
  const { user, b, v } = await preparer(fd);
  if (!isOpen(b) || b.hand_at) back(v, { error: "This booking is closed or the handover has started." });
  if (!needsQc(b)) back(v, { error: "This booking has no rigs, so it doesn't need preparing." });
  if (b.prep_at) back(v, { error: "Already being prepared." });
  await save({ ...b, prep_at: istTimestamp(), prep_by: await whoIs(user) });
  back(v, { ok: `Preparing ${b.fo_name}'s rigs. Enter the rig IDs, then mark ready.` });
}

export async function prepareBooking(fd: FormData) {
  return updateOne(fd, prepareBookingLocked);
}

async function prepareBookingLocked(fd: FormData) {
  const { user, b, all, v } = await preparer(fd);
  const markReady = field(fd, "ready") === "1";
  if (!isOpen(b) || b.hand_at) back(v, { error: "This booking is closed or the handover has started." });
  if (!needsQc(b)) back(v, { error: "This booking has no rigs, so it doesn't need preparing." });
  if (!b.prep_at) back(v, { error: `Click "Prepare rigs" for ${b.fo_name} first.` });
  if (b.ready_at) back(v, { error: `${b.fo_name}'s rigs are already ready. To change them, pull them back first.` });

  const typed = fd.getAll("rig").map((v) => String(v).trim()).filter(Boolean);
  const need = Number(b.rigs) || 0;
  if (!typed.length) back(v, { error: `Enter the rig IDs for ${b.fo_name}.` });
  if (markReady && typed.length !== need) back(v, { error: `${b.fo_name} needs ${need} rig${need === 1 ? "" : "s"}. Enter all of them before marking ready.` });
  if (typed.length > need) back(v, { error: `Only ${need} rig${need === 1 ? "" : "s"} booked.` });

  const store = getStore();
  const [found, checks] = await Promise.all([store.getItemsByIds(typed), store.list("qc_checks")]);
  const latestQc = new Map<string, { at: string; status: string }>();
  for (const c of checks) {
    const prev = latestQc.get(c.item_id);
    if (!prev || Date.parse(c.recorded_at) >= Date.parse(prev.at)) latestQc.set(c.item_id, { at: c.recorded_at, status: c.qc_status });
  }
  const ids: string[] = [];
  const problems: string[] = [];
  const takenBy = new Map<string, string>();
  for (const o of all) if (o.booking_id !== b.booking_id && isOpen(o)) for (const r of rigList(o)) takenBy.set(r, o.fo_name);
  for (const t of typed) {
    const item = found.get(t);
    if (!item || item.item_type !== "rig") { problems.push(`${t}: not a rig in the inventory`); continue; }
    const id = item.item_id;
    if (ids.includes(id)) { problems.push(`${id}: entered twice`); continue; }
    if (takenBy.has(id)) { problems.push(`${id}: already set aside for ${takenBy.get(id)}`); continue; }
    // QC passed or RTD (repaired by hardware, ready to deploy) can both be set aside.
    if (!["pass", "repaired"].includes(latestQc.get(id)?.status ?? "")) { problems.push(`${id}: not QC passed or RTD`); continue; }
    if (!["in_stock", "with_qc", "pending", "pending_qc"].includes(item.status)) { problems.push(`${id}: not in stock (${item.status.replace(/_/g, " ")})`); continue; }
    ids.push(id);
  }
  if (problems.length) back(v, { error: `Not saved. ${problems.join("; ")}.` });

  const now = istTimestamp();
  const name = await whoIs(user);
  await save({
    ...b,
    rig_ids: ids.join(";"),
    prep_at: b.prep_at || now,
    prep_by: b.prep_by || name,
    ready_at: markReady ? now : "",
    ready_by: markReady ? name : "",
  });
  back(v, { ok: markReady ? v === "qc" ? `${b.fo_name}'s rigs are ready. The IM can see them.` : `${b.fo_name}'s rigs are ready. Continue below when the FO reports.` : `Rig IDs saved for ${b.fo_name}.` });
}

export async function pullBack(fd: FormData) {
  return updateOne(fd, pullBackLocked);
}

async function pullBackLocked(fd: FormData) {
  const { user, b, v } = await preparer(fd);
  if (b.issued_at || b.hand_at) back(v, { error: "The handover has started, so the rigs can't be pulled back here." });
  const reason = field(fd, "reason").slice(0, 300);
  if (!reason) back(v, { error: "Give a reason for pulling the rigs back." });
  await save({
    ...b,
    rig_ids: "", prep_at: "", prep_by: "", ready_at: "", ready_by: "",
    edit_reason: `Rigs pulled back (${rigList(b).join(", ")}) by ${await whoIs(user)}: ${reason}`,
    edit_at: istTimestamp(),
  });
  back(v, { ok: `Rigs pulled back from ${b.fo_name}'s booking. Prepare it again.` });
}

/* ---------------- IM: reported, handover, issued, clear out, leave ---------------- */

export async function imStep(fd: FormData) {
  return updateOne(fd, imStepLocked);
}

async function imStepLocked(fd: FormData) {
  const step = field(fd, "step");
  // FO clear out: anyone on the tracker (Ops, QC, IM, admin) may record it; every other step is the IM's.
  const user = await requireRole(...(step === "exit" ? QC_TRACKER_TEAM_ROLES : QC_TRACKER_IM_ROLES));
  const from = field(fd, "from");
  const view = step === "exit" && ["ops", "qc", "im"].includes(from) ? from : "im";
  const { b } = await loadBooking(view, field(fd, "id"));
  if (b.cancel_at) back(view, { error: "This booking was cancelled." });
  if (step !== "reported" && !b.ready_at) back(view, { error: "The rigs are not marked ready yet. Set them aside and mark ready first." });
  const now = istTimestamp();
  const name = await whoIs(user);

  if (step === "reported") {
    if (!isOpen(b) || b.hand_at || b.reported_at) back("im", { error: `Already recorded by ${b.reported_by || b.leave_by || "someone else"}.` });
    let linked = b;
    if (!b.fo_id) {
      const id = field(fd, "fo");
      const person = (await getStore().list("people")).find(p => id && p.person_id === id && p.active !== "false" && (p.role === "fo" || p.role === "ifo"));
      if (!person) return back("im", { error: "Select the reporting FO from Manage people before handover." });
      linked = { ...b, fo_id: person.person_id, fo_name: person.name, fo_phone: person.mobile ?? "" };
      if (duplicateVisit(await getStore().list("qc_tracker"), linked, b.booking_id)) return back("im", { error: "This FO already has an open booking for this business visit." });
    }
    await save({ ...linked, reported_at: now, reported_by: name });
    back("im", { ok: `${linked.fo_name} reported at ${now.slice(11, 16)}.${b.ready_at ? "" : " Rig preparation is now a priority."}` });
  }
  if (step === "leave") {
    if (b.issued_at || b.hand_at) back("im", { error: "The handover has started; FO on leave can't be recorded now." });
    await save({ ...b, leave_at: now, leave_by: name });
    back("im", { ok: `${b.fo_name} marked on leave.` });
  }
  if (step === "handover") {
    if (!b.fo_id) return back("im", { error: "Verify the reporting FO first." });
    if (!b.reported_at) back("im", { error: "Record FO reported first." });
    if (!b.ready_at) back("im", { error: "The rigs are not marked ready yet." });
    if (b.hand_at) back("im", { error: `Handover was already started by ${b.hand_by || "someone else"}.` });
    if (!needsQc(b)) {
      // No rigs to send: nothing goes through the Send window, so the handover also completes the issue.
      await save({ ...b, hand_at: now, hand_by: name, issued_at: now, issued_by: name, issue_batch: "" });
      back("im", { ok: `Items issued to ${b.fo_name}.` });
    }
    await save({ ...b, hand_at: now, hand_by: name });
    // The rigs are sent in the normal Send window; that send marks the booking "Assets issued" by itself.
    redirect(`/handover/send?${new URLSearchParams({ qcBooking: b.booking_id })}`);
  }
  if (step === "exit") {
    if (!b.issued_at) back(view, { error: "Assets were not issued yet." });
    if (b.exit_at) back(view, { error: `Already cleared out by ${b.exit_by || "someone else"}.` });
    await save({ ...b, exit_at: now, exit_by: name });
    back(view, { ok: `${b.fo_name} cleared out. Receive the returned rigs on Receive items as usual.` });
  }
  back("im", { error: "Unknown step." });
}

/**
 * Assets issued: the rigs are sent to the FO the normal way (same rules, event and receipt as Send items),
 * from the hub they are in stock at, then the booking is stamped. Nothing is stamped if the send is refused.
 */
export async function issueAssets(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  const { b } = await loadBooking("im", field(fd, "id"));
  if (!b.ready_at) back("im", { error: "The rigs are not marked ready yet, so nothing can be issued." });
  if (!b.fo_id || !b.hand_at) back("im", { error: "Verify the FO and start the handover first." });
  if (b.issued_at) back("im", { error: "Already issued." });
  const name0 = await whoIs(user);
  if (!needsQc(b)) {
    // No rigs: the other items aren't tracked one by one, so just record that they were issued.
    await save({ ...b, issued_at: istTimestamp(), issued_by: name0, issue_batch: "" });
    back("im", { ok: `Items issued to ${b.fo_name}.` });
  }
  const rigs = rigList(b);
  if (!rigs.length) back("im", { error: "No rigs are set aside for this booking yet." });

  const form = new FormData();
  form.set("scanned", rigs.join("\n"));
  form.set("recipient", b.fo_id);
  form.set("by", field(fd, "by"));
  const name = name0;
  const checks = await getStore().list("qc_checks");
  const latest = new Map<string, { at: string; status: string }>();
  for (const c of checks) {
    const prev = latest.get(c.item_id);
    if (!prev || Date.parse(c.recorded_at) >= Date.parse(prev.at)) latest.set(c.item_id, { at: c.recorded_at, status: c.qc_status });
  }
  const qcStatus = new Map([...latest].map(([k, v]) => [k, v.status]));

  await run(
    form,
    `${PAGE}`,
    (targets, ctx): HandoverPlan => {
      const hubs = [...new Set(targets.map((t) => t.current_hub))];
      if (hubs.length > 1) {
        return { events: [], items: [], errors: ["The rigs are at different hubs. Receive them into one hub's stock first."] };
      }
      const fo = ctx.people.find((p) => p.person_id === b.fo_id);
      return planSend(
        targets,
        {
          fromHub: hubs[0] ?? "",
          recipient: b.fo_id,
          toHub: fo?.hub || b.hub,
          note: `QC checkout tracker: issued to ${b.fo_name}.`,
        },
        { ...ctx, qcStatus },
      );
    },
    () => ({ view: "im", ok: `Assets issued to ${b.fo_name}. The rigs are now recorded as sent to the FO.` }),
    async (plan) => {
      const batchId = plan.events[0]?.batch_id ?? "";
      await save({ ...b, issued_at: istTimestamp(), issued_by: name, issue_batch: batchId });
      if (batchId) {
        const base = await siteUrl();
        after(() => archiveReceipt(batchId, base));
      }
    },
    { roles: QC_TRACKER_IM_ROLES, actorRoles: ["im"] },
  );
}

/* ---------------- Ops: book from an uploaded Excel / CSV sheet ---------------- */

const MAX_SHEET_BYTES = 5 * 1024 * 1024;

/**
 * Reads the uploaded sheet and works out each row's FO reporting time:
 * business start − (Google Maps road time from the city's hub + 75 min). Nothing is saved here.
 */
export async function previewBookingSheet(fd: FormData): Promise<PreviewResult> {
  await requireRole(...QC_TRACKER_BOOK_ROLES);
  const file = fd.get("sheet");
  if (!(file instanceof File) || file.size === 0) return { rows: [], error: "Choose an Excel (.xlsx) or CSV file." };
  if (file.size > MAX_SHEET_BYTES) return { rows: [], error: "The file is over 5 MB. Upload a smaller sheet." };
  const day = parseDay(field(fd, "day"));
  if (!day) return { rows: [], error: "Choose the reporting date." };

  let values: string[][];
  try {
    const buf = Buffer.from(await file.arrayBuffer());
    if (/\.xlsx$/i.test(file.name) || buf.subarray(0, 2).toString() === "PK") {
      const sheets = readXlsx(buf, heading => columnOf(heading) === "location");
      values = sheets.find((sh) => sh.values.some((r) => r.some((c) => c.trim())))?.values ?? [];
    } else if (/\.xls$/i.test(file.name)) {
      return { rows: [], error: "Old .xls files can't be read. In Excel, use Save As → Excel Workbook (.xlsx) or CSV." };
    } else {
      values = parseTable(buf.toString("utf8"));
    }
  } catch (e) {
    return { rows: [], error: `Could not read the file: ${e instanceof Error ? e.message : String(e)}` };
  }
  let sheetRows;
  try {
    sheetRows = readSheetRows(values);
  } catch (e) {
    return { rows: [], error: e instanceof Error ? e.message : String(e) };
  }
  if (!sheetRows.length) return { rows: [], error: "The sheet has a heading row but no businesses under it." };

  const store = getStore();
  const [people, hubs, users, hubSheet] = await Promise.all([
    store.list("people"), store.list("hubs"), store.list("users"), readHubSheet(),
  ]);
  const fos = people.filter((p) => (p.role === "fo" || p.role === "ifo") && p.active !== "false");
  const ics = icNames(people, users);
  // Same place the Hub Overview tile shows: its fixed pin (e.g. Bangalore), else the sheet's map column,
  // else the sheet's address looked up on the map.
  const roughCities = new Set<string>();
  const hubSpot = async (city: string): Promise<[number, number] | undefined> => {
    const pin = Object.entries(MAP_PINS).find(([c]) => sameCity(c, city))?.[1];
    if (pin) return pin.pos;
    const row = hubSheet.rows.find((r) => sameCity(r.city, city));
    for (const f of row?.fields ?? []) {
      if (f.section !== "map") continue;
      const ll = parseLatLng(f.value);
      if (ll) return ll;
    }
    // Full address first; a long street line often isn't on the free map, so then the area, pin code and city.
    const parts = (row?.fields ?? []).filter((f) => f.section === "address").flatMap((f) => f.value.split(",")).map((x) => x.trim()).filter(Boolean);
    for (let k = 0; k < parts.length; k++) {
      const found = await locate([...parts.slice(k), "India"].join(", "));
      if (found) return found;
    }
    // City not on the sheet at all (e.g. Mysore, Yercaud): the city centre, flagged on the row.
    if (!row) {
      const centre = await locate(`${city}, India`);
      if (centre) roughCities.add(city);
      return centre;
    }
    return undefined;
  };

  const rows: PreviewRow[] = [];
  // Every row's location is read at the same time (Maps short links need a web request each).
  // A plain address without its city gets the row's city added, so the map looks in the right place.
  const places: (Place | undefined)[] = await mapLimit(sheetRows, 12, async (r) => {
    const p = await placeOf(r.location);
    if (p && "address" in p && sameCity(r.city, "Bangalore")) {
      const address = p.address.replace(/\b(?:bangalore|bengaluru|blr)\b/gi, "Bengaluru");
      return { address: /\bBengaluru\b/i.test(address) ? address : `${address}, Bengaluru` };
    }
    if (p && "address" in p && r.city && !p.address.toLowerCase().includes(r.city.trim().toLowerCase())) {
      return { address: `${p.address}, ${r.city.trim()}` };
    }
    return p;
  });
  for (const [i, r] of sheetRows.entries()) {
    const problems: string[] = [];
    const hub = hubForCity(hubs, r.city);
    if (!r.business) problems.push("Business name is empty");
    if (!hub) problems.push(r.city ? `No active hub for city "${r.city}"` : "City is empty");
    const rigs = Number(r.rigsRaw || "0");
    if (!Number.isInteger(rigs) || rigs < 0) problems.push(`Rigs "${r.rigsRaw}" is not a whole number`);
    const startMin = parseClock(r.startRaw);
    if (startMin === undefined) problems.push(r.startRaw ? `Can't read business start time "${r.startRaw}"` : "Business start time is empty");
    const rowDay = parseDay(r.dateRaw) ?? day;
    const { foOptions, icOptions } = sheetPicks(r.fo, r.ic, fos, ics);
    const place = places[i];

    rows.push({
      key: `r${i}`,
      line: r.line,
      business: r.business,
      city: r.city,
      hubId: hub?.hub_id ?? "",
      hubName: hub?.name ?? "",
      location: r.location,
      mapPoint: place && "latLng" in place ? place.latLng : undefined,
      mapError: !r.location ? "Location missing in sheet" : !place ? "Could not read this Maps link" : undefined,
      rigs: Number.isInteger(rigs) && rigs >= 0 ? rigs : 0,
      businessLocal: startMin === undefined ? "" : istLocal(istMs(rowDay, startMin)),
      reportLocal: "",
      foOptions, icOptions, sheetFo: r.fo, sheetIc: r.ic,
      foIds: foOptions.map(p => p.value).filter(Boolean),
      icNames: icOptions.map(p => p.value).filter(Boolean),
      note: r.note.slice(0, 200),
      problems,
    });
  }

  // Road times, one Google call per hub (and day), leaving about when the earliest FO there would leave.
  const groups = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (!r.hubId || !places[i] || !r.businessLocal) return;
    const k = `${r.hubId}|${r.businessLocal.slice(0, 10)}`;
    groups.set(k, [...(groups.get(k) ?? []), i]);
  });
  // All hubs at the same time.
  await Promise.all([...groups].map(async ([k, idx]) => {
    const hub = hubs.find((h) => h.hub_id === k.split("|")[0])!;
    const spot = await hubSpot(hub.city || hub.name);
    if (!spot) {
      idx.forEach((i) => rows[i].problems.push(`No map location or address for ${hub.city || hub.name} on the Hub Overview sheet`));
      return;
    }
    const earliest = Math.min(...idx.map((i) => Date.parse(`${rows[i].businessLocal}:00+05:30`)));
    const results = await roadTimes(spot, idx.map((i) => places[i]!), earliest - 90 * 60_000);
    results.forEach((res, j) => {
      const r = rows[idx[j]];
      if ("error" in res) {
        // Address not on the map (user 2026-12-21): not a blocker, Ops types the reporting time instead.
        r.manualTime = true;
        r.mapError = res.error;
        return;
      }
      if (res.point) r.mapPoint = res.point;
      if (res.rough) r.note = [r.note, "Exact address not on the map; time is to its area / pin code, check it"].filter(Boolean).join(" · ");
      r.roadMin = res.minutes;
      r.km = res.km;
      r.totalMin = res.minutes + PREP_AND_BUFFER_MIN;
      r.reportLocal = istLocal(Date.parse(`${r.businessLocal}:00+05:30`) - r.totalMin * 60_000);
      if (roughCities.has(hub.city || hub.name)) r.note = [r.note, `Road time from ${hub.city || hub.name} city centre (hub not on the Hub Overview sheet)`].filter(Boolean).join(" · ");
    });
  }));
  return { rows, fileName: file.name, availableIcs: ics };
}

/**
 * Books the checked rows: one booking per FO per business (rigs shared out evenly, items follow each FO's rigs), with the
 * chosen Ops in-charge(s) as who booked it. Each booking is checked like a normal one; rows that fail are
 * returned with the reason, the rest are saved.
 */
export async function bookSheetRows(fd: FormData): Promise<BookResult> {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  let input: PreviewRow[];
  try {
    input = JSON.parse(field(fd, "rows")) as PreviewRow[];
    const limit = field(fd, "mode") === "allReady" ? MAX_SHEET_ROWS : 1;
    if (!Array.isArray(input) || !input.length || input.length > limit ||
        input.some(r => typeof r?.key !== "string" || !r.key) || new Set(input.map(r => r.key)).size !== input.length) {
      return { booked: [], failed: [], message: "Select a Ready business or use Book all Ready." };
    }
  } catch {
    return { booked: [], failed: [], message: "Nothing to book. Upload the sheet again." };
  }
  const store = getStore();
  const [all, people, users] = await Promise.all([store.list("qc_tracker"), store.list("people"), store.list("users")]);
  const ics = icNames(people, users);
  const email = (user.email ?? "").toLowerCase();
  const eligibleFos = people.filter(p => (p.role === "fo" || p.role === "ifo") && p.active !== "false");
  const made: QcBooking[] = [];
  const booked: string[] = [];
  const failed: BookResult["failed"] = [];
  for (const r of input) {
    const key = String(r.key ?? "");
    try {
      if (typeof r.business !== "string" || !r.business.trim() || !r.reportLocal || !Array.isArray(r.problems) || r.problems.length) {
        throw new RowError("This business is not ready to book.");
      }
      if (![r.foOptions, r.icOptions].every(options => Array.isArray(options) && options.every(p => typeof p?.label === "string")) ||
          !Array.isArray(r.foIds) || !Array.isArray(r.icNames)) throw new RowError("Upload the sheet again to verify names");
      // Re-resolve the original cells on the server. A sheet name is a booking label,
      // never a recipient ID. Only a roster match or explicit selection links a person.
      const { foOptions, icOptions } = sheetPicks(
        String(r.sheetFo ?? r.foOptions.map(p => p.label).join(",")),
        String(r.sheetIc ?? r.icOptions.map(p => p.label).join(",")), eligibleFos, ics);
      const chosen = r.foConfirmed === true
        ? [...new Set(r.foIds.map(String))].map(value => ({ value, label: "" })) : foOptions;
      if (!chosen.length) throw new RowError("Choose at least one FO");
      if (r.foConfirmed && chosen.some(p => !eligibleFos.some(f => f.person_id === p.value))) {
        throw new RowError("Choose an active FO from the dropdown.");
      }
      const icPicked = r.icConfirmed === true ? [...new Set(r.icNames.map(String))] : icOptions.map(p => p.value || p.label);
      if (r.icConfirmed && icPicked.some(name => !ics.includes(name))) throw new RowError("Choose an IC from the current Ops list.");
      if (!icPicked.length) throw new RowError("Choose at least one Ops in-charge");
      const shares = splitRigs(Number(r.rigs) || 0, chosen.length);
      const road = r.roadMin !== undefined ? ` · road ${r.roadMin} min${r.km !== undefined ? ` (${r.km} km)` : ""} + ${PREP_AND_BUFFER_MIN} min = ${durationText((r.roadMin ?? 0) + PREP_AND_BUFFER_MIN)}` : "";
      const hand = r.manualTime && r.roadMin === undefined ? " · reporting time typed by hand (address not on the map)" : "";
      const site = (r.mapPoint?.join(", ") || String(r.location ?? "")).trim().slice(0, 140);
      const originalFo = String(r.sheetFo ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
      const sheetLabel = originalFo ? ` · Sheet FO: ${originalFo}` : "";
      const note = `${businessNote(String(r.business ?? "")) || "Business: —"}${site ? ` · Site: ${site}` : ""}${road}${hand}${sheetLabel}${r.note ? ` · ${String(r.note).slice(0, 200)}` : ""}`;
      const rowMade: QcBooking[] = [];
      for (const [j, choice] of chosen.entries()) {
        const one = new FormData();
        one.set("fo", choice.value);
        one.set("hub", String(r.hubId ?? ""));
        one.set("rigs", String(shares[j]));
        one.set("report_at", String(r.reportLocal ?? ""));
        one.set("business_at", String(r.businessLocal ?? ""));
        one.set("note", note);
        const f = await bookingFields(one, "ops", undefined, (error) => { throw new RowError(error); }, choice.value ? "" : choice.label);
        if (duplicateVisit(all, f) || duplicateVisit(made, f) || duplicateVisit(rowMade, f)) {
          throw new RowError(`${f.fo_name} already has an open booking for this business location and day`);
        }
        rowMade.push(newRow(f, { email, name: icPicked.join(", ") }));
      }
      made.push(...rowMade);
      booked.push(key);
    } catch (e) {
      if (!(e instanceof RowError)) throw e;
      failed.push({ key, message: e.message.replace(/\.$/, "") });
    }
  }
  if (made.length) {
    await store.appendRows("qc_tracker", made);
    revalidatePath(PAGE);
  }
  const message = `Booked ${made.length} visit${made.length === 1 ? "" : "s"} from ${booked.length} row${booked.length === 1 ? "" : "s"}.${failed.length ? ` ${failed.length} row${failed.length === 1 ? "" : "s"} not booked (see the reasons in red).` : ""}`;
  return { booked, failed, message };
}
