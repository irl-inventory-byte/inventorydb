"use server";

import { AsyncLocalStorage } from "node:async_hooks";
import { revalidatePath } from "next/cache";
import { MAX_BULK_ROWS } from "./bulk-booking-limit";
import { outgoingMove } from "@/lib/rig-replacement";
import { latestQcMap } from "@/lib/rig-state";
import { allocationSlots, invalidReservation, needsReassignment, pendingSwaps, recoverPartialReturns, replacementSend, reservations, reservedIds, slotLog, slotsOf, swapVersion, withSlots, type RigSlot } from "@/lib/qc-swaps";
import { reservationHistory, returnIssuedRigs } from "@/lib/qc-return";
import { canReturnIssued, returnVersion, allocationVersion, canReassign, canResizeBooking } from "@/lib/qc-cycle";
import { currentAllocations, currentTicket, handoverOwner, handoverConflict, withBooking, withBookings, expired } from "@/lib/qc-cycle";
import { redirect } from "next/navigation";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { prepareQcReceipt } from "@/lib/receipt-archive";
import { siteUrl } from "../handover/actions";
import { newId } from "@/lib/new-id";
import {
  KIT_PER_RIG,
  MAX_KIT_COUNT,
  QC_TRACKER_BOOK_ROLES,
  preparationStarted,
  QC_TRACKER_IM_ROLES,
  QC_TRACKER_QC_ROLES,
  fromLocalInput,
  isLateBooking,
  activeBooking, isOpen,
  kitCounts,
  LATE_CLEARED_KEY,
  lateCounts,
  NO_QC_BY,
  needsQc,
  rigList,
  businessNote,
  duplicateVisit,
  isQcCity,
  activeFieldPerson, matchesBookedOfficer,
} from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import {
  bookingCityKey,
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
  MAX_RIGS_PER_BOOKING,
  validRigTotal,
  type BookResult,
  type PreviewResult,
  type PreviewRow,
} from "@/lib/booking-sheet";
import { bookingFo, cityOfHub, cityRoster } from "./booking-roster";
import { parseTable } from "@/lib/csv";
import { readHubSheet, parseLatLng } from "@/lib/hub-sheet";
import { locate, mapLimit, placeOf, roadTimes, type Place } from "@/lib/route-time";
import { MAP_PINS } from "@/lib/hub-pins";
import { readXlsx } from "@/lib/xlsx-read";

const PAGE = "/qc-tracker";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
// Only intercept tracker feedback for an in-place save. Login and Send redirects
// still navigate normally, and concurrent requests retain their own response mode.
const inQueue = new AsyncLocalStorage<boolean>();
class TicketFeedback extends Error {
  constructor(readonly message: string, readonly failed: boolean, readonly reassignId?: string) { super(message); }
}
function back(view: string, q: Record<string, string>): never {
  if (inQueue.getStore() && !q.ticket && (q.error || q.ok)) {
    throw new TicketFeedback(q.error || q.ok, !!q.error, q.reassignId);
  }
  redirect(`${PAGE}?${new URLSearchParams({ view, ...q })}`);
}

export async function saveTicket(action: string, fd: FormData) {
  const handlers = new Map<string, (data: FormData) => Promise<void>>([
    ["startPrep", startPrep], ["prepareBooking", prepareBooking], ["pullBack", pullBack],
    ["changeRigCount", changeRigCount],
    ["replaceReservedRig", replaceReservedRig],
    ["assignReturnedRig", assignReturnedRig],
    ["imStep", imStep], ["imCancel", imCancel], ["cancelBooking", cancelBooking],
  ]);
  const handler = handlers.get(action);
  if (!handler) return { failed: true, message: "Unknown ticket action." };
  try {
    await inQueue.run(true, () => handler(fd));
    return { failed: false, message: "Saved." };
  } catch (err) {
    if (!(err instanceof TicketFeedback)) throw err;
    return { failed: err.failed, message: err.message, reassignId: err.reassignId };
  }
}


type User = Awaited<ReturnType<typeof requireRole>>;

export async function retryIssueReceipt(id: string) {
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  if (user.viewOnly) return { message: "View-only accounts cannot prepare receipts.", done: true };
  const ticket = (await getStore().list("qc_tracker")).find(b => b.booking_id === id);
  if (!ticket?.issued_at || !ticket.issue_batch?.trim() || !ticket.fo_id || ticket.cancel_at || ticket.leave_at) {
    return { message: "No eligible issued batch found. Refresh the ticket.", done: true };
  }
  try {
    const result = await prepareQcReceipt(ticket.issue_batch, await siteUrl(), ticket.fo_id, true);
    if (result === "existing") return { message: "Receipt already recorded. No new email sent.", done: true };
    if (result === "claimed") return { message: "No archive entry yet. Email preparation started, so no new email was sent. Check again shortly. If the entry is still missing, contact an admin.", done: false };
    if (result === "notSent") return { message: "Receipt archived, but email was not confirmed. Contact an admin.", done: true };
    return { message: "Receipt prepared and emailed to the FO.", done: true };
  } catch (error) {
    console.error("QC receipt recovery failed", ticket.issue_batch, error);
    return { message: "Could not confirm receipt preparation. Assets are still issued. Retry the check or contact an admin.", done: false };
  }
}

async function whoIs(user: User) {
  const people = await getStore().list("people");
  return displayName(people, user.personId ?? "") || user.name || user.email || "";
}

async function loadBooking(view: string, id: string) {
  const store = getStore();
  const [rows, checks] = await Promise.all([store.list("qc_tracker"), store.list("qc_checks")]);
  const all = currentAllocations(rows, checks);
  const b = all.find((r) => r.booking_id === id);
  if (!b) back(view, { error: "That booking was not found. Refresh the page." });
  return { b: b!, all };
}

async function save(original: QcBooking, view: string, changes: Partial<QcBooking>) {
  // Check the original schedule after async validation, before an edit or closure can mask expiry.
  if (expired(original)) back(view, { error: "This booking expired at midnight IST." });
  await getStore().upsert("qc_tracker", [{ ...original, ...changes, updated_at: istTimestamp() }]);
  revalidatePath(PAGE);
}

async function updateOne(fd: FormData, action: (data: FormData) => Promise<void>) {
  return withBooking(field(fd, "id"), () => action(fd));
}

/* ---------------- Ops (IC login): book, edit, cancel ---------------- */

type Fail = (error: string) => never;

/** A typed time must be later than now; an edit may keep the time it already had. */
function futureTime(fail: Fail, label: string, v: string, kept?: string) {
  if (!v || v === kept) return;
  if (Date.parse(v) <= Date.now()) fail(`${label} must be later than the current time.`);
}

async function bookingFields(fd: FormData, view: string, was?: QcBooking, fail: Fail = (error) => back(view, { error }), review = fd) {
  const store = getStore();
  const [people, hubs] = await Promise.all([store.list("people"), store.list("hubs")]);
  const fo = people.find((p) => p.person_id === field(fd, "fo") && p.active !== "false" && (p.role === "fo" || p.role === "ifo"));
  if (!fo) fail("Choose the FO. Not on the list? Add them in Manage people first.");
  const hub = hubs.find((h) => h.hub_id === field(fd, "hub") && h.active !== "false");
  if (!hub) fail("Choose the location.");
  if (!was || was.fo_id !== fo!.person_id || was.hub !== hub!.hub_id) {
    const current = bookingFo(fo!, hubs.find(h => h.hub_id === fo!.hub));
    if (!current.city || current.city !== bookingCityKey(cityOfHub(hub))) fail("Select an active FO from the booking city.");
    if (!was && review.get(`review:${current.id}`) !== current.label)
      fail("FO details changed or were not confirmed. Refresh and check the name and email again.");
  }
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
    ["rig_ids", "prep_at", "prep_by", "ready_at", "ready_by", "reported_at", "reported_by", "hand_at", "hand_by", "handover_owner", "handover_name", "issued_at",
      "issued_by", "issue_batch", "returned_at", "release_log", "confirmed_at", "confirmed_by", "exit_at", "exit_by", "leave_at", "leave_by", "cancel_at", "cancel_by", "cancel_reason",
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
  const all = (await getStore().list("qc_tracker")).map(row => currentTicket(row));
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

const bulkDefaults = new Map<string, string>([["rigs", "1"]]);
for (const item of KIT_PER_RIG) bulkDefaults.set(`kit_${item.key}`, String(item.perRig));

function populatedBookingRows(fd: FormData, count: number) {
  const populated = new Set<number>();
  for (const [name, value] of fd) {
    const match = /^(fo|hub|rigs|report_at|business|note|kit_.+)_(\d+)$/.exec(name);
    if (!match) continue;
    const index = Number(match[2]);
    const text = String(value).trim();
    if (text === (bulkDefaults.get(match[1]) ?? "")) continue;
    // Clearing a quantity is an edit within the form, but blank spare fields are harmless.
    if (index >= count) {
      if (text) return null;
      continue;
    }
    populated.add(index);
  }
  return populated;
}

/**
 * Bulk booking: rows sent as fo_<n>, hub_<n>, rigs_<n>, report_at_<n>, note_<n>, kit_<key>_<n>. Each row is
 * checked the same way as a single booking (0 rigs → straight to the IM). Return failures by
 * submitted field index, not by the number of nonempty rows.
 */
export async function createBulkBookings(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const rows = field(fd, "rows");
  const count = Number(rows);
  const invalidRows = { message: "No bookings were saved. The row count is invalid. Check the rows and submit again.", failed: [] };
  if (fd.getAll("rows").length !== 1 || !/^[1-9]\d*$/.test(rows)) return invalidRows;
  if (count > MAX_BULK_ROWS) {
    back("ops", { mode: "bulk", error: `No bookings were saved. Submit up to ${MAX_BULK_ROWS} rows at a time.` });
  }
  const populated = populatedBookingRows(fd, count);
  if (!populated) return invalidRows;
  const all = (await getStore().list("qc_tracker")).map(row => currentTicket(row));
  const by = { email: (user.email ?? "").toLowerCase(), name: await whoIs(user) };
  const made: QcBooking[] = [];
  const failed: { index: number; reason: string }[] = [];
  const attempted = populated.size;
  for (let i = 0; i < count; i++) {
    if (!populated.has(i)) continue;
    const one = new FormData();
    for (const k of ["fo", "hub", "rigs", "report_at", "business", "note"]) one.set(k, field(fd, `${k}_${i}`));
    for (const k of KIT_PER_RIG) one.set(`kit_${k.key}`, field(fd, `kit_${k.key}_${i}`));
    try {
      const f = await bookingFields(one, "ops", undefined, (error) => { throw new RowError(error); }, fd);
      if (duplicateVisit(all, f) || duplicateVisit(made, f)) throw new RowError(`${f.fo_name} already has an open booking for this business location and day`);
      made.push(newRow(f, by));
    } catch (e) {
      if (!(e instanceof RowError)) throw e;
      failed.push({ index: i, reason: e.message });
    }
  }
  if (!attempted) return { message: "Fill in at least one row.", failed };
  if (made.length) {
    await getStore().appendRows("qc_tracker", made);
    revalidatePath(PAGE);
  }
  const ok = `Created ${made.length} of ${attempted} booking${attempted === 1 ? "" : "s"}.`;
  if (failed.length) return { message: `${ok} Correct the remaining rows and submit again.`, failed };
  return back("ops", { ok });
}

export async function editBooking(fd: FormData) {
  return updateOne(fd, editBookingLocked);
}

async function editBookingLocked(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const { b } = await loadBooking("fo", field(fd, "id"));
  if (user.role !== "admin" && (preparationStarted(b) || needsReassignment(b))) {
    back("ops", { error: "Preparation has started. Use Edit rig count to change only the number of rigs." });
  }
  if (!isOpen(b) || b.reported_at) back("ops", { error: "This booking can't be edited any more: the FO has reported, or it was closed." });
  const reason = field(fd, "reason").slice(0, 300);
  const f = await bookingFields(fd, "ops", b);
  if (duplicateVisit((await getStore().list("qc_tracker")).map(row => currentTicket(row)), f, b.booking_id)) {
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
  await save(b, "ops", {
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
  return cancelTicket(fd, user, field(fd, "from") === "qc" ? "qc" : "ops");
}

export async function imCancel(fd: FormData) {
  return updateOne(fd, async data => cancelTicket(data, await requireRole(...QC_TRACKER_IM_ROLES), "im"));
}

// Cancelling an active ticket never reverses an issue or receipt.
async function cancelTicket(fd: FormData, user: User, view: "ops" | "im" | "qc") {
  const admin = user.role === "admin" && !user.viewOnly;
  if (user.viewOnly || (!admin && view === "qc")) back(view, { error: "You cannot cancel this ticket." });
  const { b } = await loadBooking(view, field(fd, "id"));
  if (b.cancel_at) back(view, { error: "This ticket was already cancelled." });
  if (!activeBooking(b)) back(view, { error: "This ticket is complete and cannot be cancelled." });
  if (!admin && view === "ops" && (!isOpen(b) || b.reported_at)) {
    back(view, { error: "This booking can't be cancelled: the FO has reported, or it was already closed." });
  }
  if (!admin && view === "im") {
    if (!b.ready_at) back(view, { error: "The rigs are not marked ready yet. Set them aside and mark ready first." });
  }
  const reason = cancelReason(fd, view);
  await save(b, view, { cancel_at: istTimestamp(), cancel_by: await whoIs(user), cancel_reason: reason,
    handover_owner: "", handover_name: "" });
  back(view, { ok: `Booking for ${b.fo_name} cancelled.` + (b.issued_at || b.issue_batch
    ? " Inventory and receipts are unchanged. Use Receive items for any returns." : "") });
}

/** Admin: cancel every ticked booking (from Records) with one reason. */
export async function cancelSelected(fd: FormData) {
  const user = await requireRole("admin");
  if (user.role !== "admin" || user.viewOnly) back("records", { error: "Only admins can cancel selected tickets." });
  const ids = fd.getAll("ids").map((v) => String(v)).filter(Boolean);
  const keep = Object.fromEntries(["from", "to", "hub", "q", "fo", "ops", "ic", "qc", "im"].map((k) => [k, field(fd, k)]).filter(([, v]) => v));
  if (!ids.length) back("records", { ...keep, error: "Tick at least one booking." });
  const reason = cancelReason(fd, "records", keep);
  const name = await whoIs(user);
  const done: QcBooking[] = [];
  const failed: string[] = [];
  const selected = new Set(ids);
  await withBookings(selected, async () => {
    const rows = await getStore().list("qc_tracker");
    const at = Date.now();
    const now = istTimestamp(new Date(at));
    const all = new Map(rows.map(row => [row.booking_id, row]));
    for (const id of selected) {
      const b = all.get(id);
      if (!b) failed.push(`${id}: not found`);
      else if (!activeBooking(b) || expired(b, at)) failed.push(`${b.fo_name}: already closed`);
      else done.push({ ...currentTicket(b, at), handover_owner: "", handover_name: "", cancel_at: now, cancel_by: name, cancel_reason: reason, updated_at: now });
    }
    if (done.length) {
      await getStore().upsert("qc_tracker", done);
      revalidatePath(PAGE);
    }
  });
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
  const counts = lateCounts(all.map(row => currentTicket(row)));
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
  await save(b, "fo", { late_comment: comment, late_comment_at: istTimestamp(), late_comment_by: await whoIs(user) });
  back2({ ok: `Late reason saved for ${b.fo_name}.` });
}

/* ---------------- QC: rig IDs, ready, pull back ---------------- */

/**
 * Who prepares this booking's rigs: the QC team for Bangalore, the IM for other cities (see isQcCity).
 * Admins can do either. Returns the page to go back to ("qc" or "im").
 */
async function preparer(fd: FormData, forPullback = false) {
  const user = await requireRole(...new Set([...QC_TRACKER_QC_ROLES, ...QC_TRACKER_IM_ROLES]));
  const from = field(fd, "from") === "im" ? "im" : "qc";
  const { b, all } = await loadBooking(from, field(fd, "id"));
  // IM can receive issued rigs even where QC owns preparation.
  if (forPullback && b.issued_at && from === "im" && QC_TRACKER_IM_ROLES.includes(user.role)) {
    if (!(await getStore().list("hubs")).some(h => h.hub_id === b.hub && h.active !== "false"))
      back(from, {error:"The receiving hub is no longer active."});
    return { user, b, all, v: from };
  }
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
  if (user.viewOnly || !isOpen(b) || b.hand_at || b.handover_owner || b.issue_batch)
    back(v, { error: "This booking is closed or unavailable for preparation." });
  if (!needsQc(b)) back(v, { error: "This booking has no rigs, so it doesn't need preparing." });
  if (b.prep_at || b.ready_at) back(v, { error: "Preparation already started. Refresh the ticket." });
  if (fd.has("qcVersion") && field(fd, "qcVersion") !== allocationVersion(b))
    back(v, { error: "The ticket changed. Refresh it before starting preparation." });
  await save(b, v, { prep_at: istTimestamp(), prep_by: await whoIs(user) });
  back(v, { ok: `Preparing ${b.fo_name}'s rigs. Enter the rig IDs, then mark ready.` });
}

export async function prepareBooking(fd: FormData) {
  // Competing tickets must re-read reservations after the other allocation saves.
  if (!field(fd, "id")) return back("qc", {error: "Select a booking first."});
  return withBooking("", () => updateOne(fd, prepareBookingLocked));
}

async function prepareBookingLocked(fd: FormData) {
  const { user, b, all, v } = await preparer(fd);
  const replace = field(fd, "replace") === "1";
  const reason = field(fd, "reason").slice(0, 300);
  if (user.viewOnly || b.handover_owner || (fd.has("qcVersion") && field(fd,"qcVersion") !== allocationVersion(b)))
    return back(v, {error:"The ticket changed. Close and reopen it before preparing the rigs."});
  const markReady = replace || field(fd, "ready") === "1";
  if (b.issue_batch) return back(v, {error: "This ticket already has an issue receipt."});
  // Preserve the existing full physical reinspection path. A reservation
  // release, in contrast, must never overwrite the other reserved positions.
  if (needsReassignment(b) && !slotsOf(b).length) return back(v, {error:"Use Reassign beside each pulled-back rig first."});
  if (replace) {
    if (!b.ready_at || field(fd, "previous") !== b.rig_ids || field(fd, "foId") !== b.fo_id || field(fd, "readyAt") !== b.ready_at)
      return back(v, {error: "The allocation changed. Refresh the ticket before replacing rigs."});
    if (b.handover_owner) return back(v, {error: "Release the unfinished handover before changing rigs."});
    if (!reason) return back(v, {error: "Enter a reason for changing the rig allocation."});
  }
  if (!isOpen(b) || b.hand_at) back(v, { error: "This booking is closed or the handover has started." });
  if (!needsQc(b)) back(v, { error: "This booking has no rigs, so it doesn't need preparing." });
  if (!b.prep_at) back(v, { error: `Click "${v === "qc" ? "Start preparing" : "Prepare rigs"}" for ${b.fo_name} first.` });
  if (b.ready_at && !replace) back(v, { error: `${b.fo_name}'s rigs are already ready. Use Change rig allocation to replace them.` });

  const entered = fd.getAll("rig").map((value) => String(value).trim()).filter(Boolean);
  // The QC form supplies the numeric part. Older open forms may send a full ID.
  if ((replace || v === "qc") && entered.some(value => !/^(?:IC-)?[0-9]+$/i.test(value))) {
    return back(v, { error: "Enter only digits after IC- for each rig." });
  }
  const typed = (replace || v === "qc") ? entered.map(value => `IC-${value.replace(/^IC-/i, "")}`) : entered;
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
  for (const o of all) if (o.booking_id !== b.booking_id) for (const r of reservations(o)) takenBy.set(r, o.fo_name);
  if (pendingSwaps(b).length) return back(v, {error:"Use Reassign on each returned rig to finish this ticket."});
  for (const t of typed) {
    const item = found.get(t);
    if (!item || item.item_type !== "rig") { problems.push(`${t}: not a rig in the inventory`); continue; }
    const id = item.item_id;
    if (ids.includes(id)) { problems.push(`${id}: entered twice`); continue; }
    if (takenBy.has(id)) { problems.push(`${id}: already set aside for ${takenBy.get(id)}`); continue; }
    // QC passed or RTD (repaired by hardware, ready to deploy) can both be set aside.
    if (!["pass", "repaired"].includes(latestQc.get(id)?.status ?? "")) { problems.push(`${id}: not QC passed or RTD`); continue; }
    if (markReady && !["in_stock", "pending"].includes(item.status)) { problems.push(`${id}: send the rig to the IM before marking ready`); continue; }
    if (!["in_stock", "with_qc", "pending"].includes(item.status)) { problems.push(`${id}: not in stock (${item.status.replace(/_/g, " ")})`); continue; }
    ids.push(id);
  }
  if (problems.length) back(v, { error: `Not saved. ${problems.join("; ")}.` });

  const now = istTimestamp();
  const name = await whoIs(user);
  await save(b, v, {
    ...(replace && {
      edit_count: String((Number(b.edit_count) || 0) + 1),
      edit_at: now,
      edit_reason: `Allocation ${b.rig_ids} → ${ids.join(";")} by ${name}: ${reason}`,
    }),
    rig_ids: ids.join(";"),
    ...(allocationSlots(b).length && ids.join(";") !== b.rig_ids ? {release_log:slotLog(b,[])} : {}),
    ready_at: markReady ? now : "",
    ready_by: markReady ? name : "",
  });
  back(v, { ok: markReady ? v === "qc" ? `${b.fo_name}'s rigs are ready. The IM can see them.` : `${b.fo_name}'s rigs are ready. Continue below when the FO reports.` : `Rig IDs saved for ${b.fo_name}.` });
}

/** A physical return event or reservation release identifies exactly one position. */
export async function assignReturnedRig(fd: FormData) {
  const id = field(fd, "id");
  const event = field(fd, "returned");
  const digits = field(fd, "rig").replace(/^IC-/i, "");
  if (!id || id.length > 128 || !event || event.length > 128 || fd.getAll("rig").length !== 1 || !/^\d{1,32}$/.test(digits))
    return back("qc", {error:"Enter one replacement IC number, digits only."});
  return withBooking("", () => updateOne(fd, async () => {
    const {user,b:stored,all,v} = await preparer(fd);
    const fail = (error: string): never => back(v, {error});
    if (user.viewOnly || !(v === "qc" ? QC_TRACKER_QC_ROLES : QC_TRACKER_IM_ROLES).includes(user.role))
      return fail("Only the team preparing this booking can assign a replacement.");
    const store = getStore();
    const checks = await store.list("qc_checks");
    const [b] = recoverPartialReturns([stored],checks);
    const slots = allocationSlots(b);
    const released = !b.issued_at && !slotsOf(b).length;
    const slot = slots.find(s => s.returned === event);
    if (!slot || !activeBooking(b) || b.handover_owner || field(fd,"version") !== swapVersion(b) ||
        (b.issued_at ? !canReturnIssued(b) : !!(b.ready_at || b.issue_batch || b.hand_at)) ||
        (!released && slots.length !== Number(b.rigs)))
      return fail("This return changed or handover started. Refresh the ticket before reassigning.");
    const next = `IC-${digits}`;
    if (next === slot.id || next === slot.next) return fail("Enter a different IC number.");
    if (rigList(b).includes(next) || all.some(other => reservations(other).includes(next)))
      return fail(`${next} is already assigned. Choose another rig.`);
    // allocationSlots returns a fresh copy. Keep the remaining positions in their original order.
    slot.next = next;
    const ids = reservedIds(slots);
    const ready = !b.issued_at && ids.length === Number(b.rigs);
    const validate = ready ? ids : [next];
    const [items, actor] = await Promise.all([store.getItemsByIds(validate),whoIs(user)]);
    if (!actor) return fail("Sign in again to assign a replacement.");
    const qc = latestQcMap(checks);
    for (const rig of validate) {
      const item = items.get(rig);
      if (!item || item.item_id !== rig || item.item_type !== "rig" || item.current_hub !== b.hub ||
          !["in_stock","pending"].includes(item.status) || !["pass","repaired"].includes(qc.get(rig) ?? ""))
        return fail(`${rig} must be QC passed or RTD and in stock or pending receipt at this hub.`);
    }
    const at = istTimestamp();
    slot.reservedAt = at;
    slot.reservedBy = actor;
    const invalid = ready && invalidReservation(slots,checks);
    if (invalid) return fail(`QC changed for ${invalid}. Replace that reservation first.`);
    const changes = {
      release_log:slotLog(b,slots,released || ready ? "reservation-slots" : "rig-slots"),
      edit_count:String((Number(b.edit_count)||0)+1),edit_at:at,
      edit_reason:`Replacement for ${slot.id}: ${next} reserved by ${actor}`,
      ...(!b.issued_at && !b.prep_at && {prep_at:at,prep_by:actor}),
      ...((released || ready) && {rig_ids:ids.join(";")}),
      ...(ready && {ready_at:at,ready_by:actor}),
    };
    try {
      await save(b,v,changes);
    } catch (error) {
      if (error instanceof TicketFeedback || expired(b)) throw error;
      console.error(JSON.stringify({event:"qc_replacement_save_failed",ticket:id}));
      return fail("Could not confirm this replacement. Refresh the ticket before retrying.");
    }
    console.info(JSON.stringify({event:"qc_replacement_reserved",ticket:id}));
    return back(v,{ok:`${slot.id} → ${next} reserved. ${ready || b.issued_at ? "Ready for IM handover." : "Assign the remaining rigs."}`});
  }));
}

/** Swap one reservation on this ticket. Moving a rig to a different FO is a separate Send flow. */
export async function replaceReservedRig(fd: FormData) {
  const user = await requireRole("im", "qc", "admin");
  const view = field(fd, "from") === "im" ? "im" : "qc";
  const fail = (error: string): never => back(view, { error });
  if (user.viewOnly || (user.role !== "admin" && user.role !== view)) return fail("You cannot update this reservation.");
  const id = field(fd, "id");
  const previous = field(fd, "previousRig");
  const digits = field(fd, "rig").replace(/^IC-/i, "");
  if (!id || id.length > 128 || !/^IC-\d{1,32}$/.test(previous) ||
      fd.getAll("rig").length !== 1 || !/^\d{1,32}$/.test(digits))
    return fail("Enter one IC number, digits only.");
  const next = `IC-${digits}`;
  if (next === previous) return fail("Enter a different IC number.");
  const actor = await whoIs(user);
  if (!actor) return fail("Sign in again to update this reservation.");

  // Serialize with preparation and cross-ticket reassignment before taking the ticket lock.
  return withBooking("", () => withBooking(id, async () => {
    const store = getStore();
    const [rows, checks, items] = await Promise.all([
      store.list("qc_tracker"), store.list("qc_checks"), store.getItemsByIds([next]),
    ]);
    const all = currentAllocations(rows, checks);
    const ticket = all.find(b => b.booking_id === id);
    if (!ticket || !canReassign(ticket) || allocationVersion(ticket) !== field(fd, "allocationVersion"))
      return fail("The ticket changed or handover has started. Refresh before reassigning.");
    const rigs = rigList(ticket);
    const index = rigs.indexOf(previous);
    if (index < 0) return fail("This rig is no longer reserved on this ticket.");
    if (rigs.includes(next) || all.some(b => b !== ticket && reservations(b).includes(next)))
      return fail(`${next} is already reserved. Enter a different IC number.`);
    const item = items.get(next);
    if (!item || item.item_type !== "rig" || item.item_id !== next) return fail(`${next} is not a rig in inventory.`);
    if (item.current_hub !== ticket.hub || !["in_stock", "pending"].includes(item.status) ||
        !["pass", "repaired"].includes(latestQcMap(checks).get(next) ?? ""))
      return fail(`${next} must be QC passed or RTD and in stock or pending receipt at this hub.`);

    rigs[index] = next;
    const outstanding = rigs.length < Number(ticket.rigs) && outgoingMove(ticket);
    const audit = `Replaced ${previous} with ${next} by ${actor}`;
    await save(ticket, view, {
      rig_ids: rigs.join(";"), edit_at: istTimestamp(),
      edit_count: String((Number(ticket.edit_count) || 0) + 1),
      edit_reason: outstanding ? `${audit}\n${outstanding.audit}` : audit,
    });
    back(view, { ok: `${previous} replaced with ${next} for ${ticket.fo_name}.` });
  }));
}

export async function reassignRig(fd: FormData) {
  const user = await requireRole("im", "qc", "admin");
  const view = user.role === "qc" || (user.role === "admin" && field(fd,"view") === "qc") ? "qc" : "im";
  const fail = (error:string):never => back(view,{error});
  const from = field(fd,"from"), to = field(fd,"to");
  const rig = field(fd,"rig"), remove = field(fd,"remove");
  if (user.viewOnly || !["im","qc","admin"].includes(user.role)) return fail("You cannot reassign rigs.");
  if (!from || !to || from === to || from.length > 128 || to.length > 128 ||
      !/^IC-\d{1,32}$/.test(rig) || field(fd,"confirm") !== "yes") return fail("Confirm a rig and two different tickets.");
  const actor = await whoIs(user);
  if (!actor) return fail("Sign in again to confirm the reassignment.");
  const store = getStore();
  // Use the preparation lock first, then serialize both tickets against Send and expiry.
  await withBooking("", () => withBookings(new Set([from,to]), async () => {
    const [rows,checks] = await Promise.all([store.list("qc_tracker"),store.list("qc_checks")]);
    const all = currentAllocations(rows, checks);
    const a = all.find(b=>b.booking_id === from), b = all.find(b=>b.booking_id === to);
    if (!a || !b || !canReassign(a) || !canReassign(b) || a.hub !== b.hub || a.fo_id === b.fo_id ||
        allocationVersion(a) !== field(fd,"sourceVersion") || allocationVersion(b) !== field(fd,"targetVersion"))
      return fail("Allocation changed or unavailable. Refresh both tickets and release any active handover first.");
    const previous = rigList(a), target = rigList(b);
    if (!previous.includes(rig) || target.includes(rig) ||
        (target.length === Number(b.rigs) ? !target.includes(remove) : !!remove) ||
        all.some(o=>o !== a && reservations(o).includes(rig)))
      return fail("Check the rig and replacement selection. Nothing was changed.");
    const next = [...target.filter(id=>id !== remove),rig];
    const items = await store.getItemsByIds(next);
    const latest = new Map<string,typeof checks[number]>();
    for (const c of checks) {
      const old = latest.get(c.item_id);
      if (!old || Date.parse(c.recorded_at) >= Date.parse(old.recorded_at)) latest.set(c.item_id,c);
    }
    const eligible = (id:string) => {
      const item = items.get(id);
      return item?.item_type === "rig" && item.current_hub === a.hub && ["in_stock","pending"].includes(item.status)
        && ["pass","repaired"].includes(latest.get(id)?.qc_status ?? "");
    };
    if (!eligible(rig)) return fail(`${rig} must be QC passed or repaired and in stock or pending receipt at this hub.`);
    const ready = next.length === Number(b.rigs) && next.every(eligible);
    const at = istTimestamp();
    const reason = `Reassigned ${rig}: ${a.fo_name} (${from}) → ${b.fo_name} (${to}) by ${actor}${remove ? `; released ${remove}` : ""}`;
    const edit = (row:QcBooking) => ({
      ...row, updated_at:at, edit_at:at, edit_count:String((Number(row.edit_count)||0)+1),
      edit_reason:reason, ready_at:"", ready_by:"", handover_owner:"", handover_name:"",
    });
    // A partial incoming transfer must not hide a previous outgoing shortage.
    const outstanding = next.length < Number(b.rigs) ? outgoingMove(b) : undefined;
    if (expired(a) || expired(b)) return fail("The reporting day ended. Refresh the tracker.");
    try {
      await store.upsert("qc_tracker",[
        {...edit(a),rig_ids:previous.filter(id=>id!==rig).join(";")},
        {...edit(b),edit_reason:outstanding ? `${reason}\n${outstanding.audit}` : reason,
          rig_ids:next.join(";"),prep_at:b.prep_at || at,prep_by:b.prep_by || actor,
          ready_at:ready ? at : "",ready_by:ready ? actor : ""},
      ]);
    } catch {
      console.error(JSON.stringify({event:"qc_reassignment_failed",from,to}));
      return fail("Could not confirm reassignment. Refresh both tickets before retrying.");
    }
    console.info(JSON.stringify({event:"qc_rig_reassigned",from,to,ready}));
    revalidatePath(PAGE);
    back(view,{ok:`${rig} reassigned to ${b.fo_name}. ${a.fo_name} needs a replacement. ${ready ? "Rigs ready." : "Finish preparing the remaining rigs."} Nothing sent.`});
  }));
}

// A change of plan only updates the unissued reservation. The preparer must
// still confirm readiness, including the current QC status of the kept rigs.
async function resizeBooking(fd: FormData, user: User, b: QcBooking, view: "ops" | "qc", pulling = false) {
  const fail = (error: string): never => back(view, {error});
  if (user.viewOnly || !canResizeBooking(b) || field(fd, "allocationVersion") !== allocationVersion(b))
    return fail("The ticket changed or handover started. Refresh before changing the rig count.");
  const reason = field(fd, "reason");
  if (!reason || reason.length > 300) return fail("Give a reason for the count change (up to 300 characters).");
  const previous = Number(b.rigs);
  const reserved = rigList(b);
  const selected = fd.getAll("returnRig").map(String);
  const remove = new Set(selected);
  const raw = field(fd, "rigs");
  const count = pulling ? previous - selected.length : Number(raw);
  if ((!pulling && !/^\d{1,2}$/.test(raw)) || count < 1 || count > MAX_RIGS_PER_BOOKING || count === previous)
    return fail(`Choose a different rig count from 1 to ${MAX_RIGS_PER_BOOKING}.`);
  const slots = allocationSlots(b);
  const missing = slots.filter(s => s.returned && !s.next).length;
  if (view === "qc" && !pulling && (count >= previous || previous - count > missing))
    return fail("Only pulled-back rigs awaiting reassignment can be removed here.");
  const releases = pulling ? selected.length : Math.max(0, reserved.length - count);
  if (remove.size !== releases || selected.length !== releases || selected.some(id => !reserved.includes(id)))
    return fail(`Select exactly ${releases} reserved rig(s) to release.`);
  const kept = reserved.filter(id => !remove.has(id));
  // Drop superseded vacancies, not existing reservations or assigned replacements.
  let vacancies = Math.max(0, previous - count - releases);
  const remainingSlots = slots.filter(slot => {
    if (slot.returned && !slot.next && vacancies > 0) { vacancies--; return false; }
    return !remove.has(slot.next || slot.id);
  });
  const actor = await whoIs(user);
  if (!actor) return fail("Sign in again to change the rig count.");
  const at = istTimestamp();
  const history = reservationHistory(b);
  const team = view === "qc" ? "QC" : "Ops";
  const change = `Rig count ${previous} → ${count} by ${team} (${actor}): ${reason}`;
  if (selected.length) history.push({
    batch:newId("release"), reservation:true, checkout:"", receiver:actor, team,
    returnedAt:at, reason:change, rigs:selected,
  });
  // Single bookings also save calculated defaults as numbers. Scale those
  // with the new total, leaving nonstandard quantities (including 0) intact.
  const kit = (b.kit ?? "").split(";").map((value,i) =>
    KIT_PER_RIG[i] && value === String(KIT_PER_RIG[i].perRig * previous) ? "" : value
  ).join(";");
  const outstanding = kept.length < count && outgoingMove(b);
  await save(b,view,{
    rigs:String(count), kit, rig_ids:kept.join(";"),
    release_log:withSlots(history,remainingSlots,"reservation-slots"),
    ready_at:"", ready_by:"", edit_at:at, edit_count:String((Number(b.edit_count) || 0) + 1),
    edit_reason:outstanding ? `${change}\n${outstanding.audit}` : change,
  });
  return back(view,{ok:`${b.fo_name}: ${previous} → ${count} rigs. ${kept.length} reserved. Confirm preparation before handover.`});
}

export async function changeRigCount(fd: FormData) {
  const from = field(fd,"from");
  if (from !== "ops" && from !== "qc") return back("ops",{error:"Invalid team."});
  return updateOne(fd,async () => {
    if (from === "ops") {
      const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
      const {b} = await loadBooking(from,field(fd,"id"));
      return resizeBooking(fd,user,b,from);
    }
    const {user,b,v} = await preparer(fd);
    if (v !== "qc" || !QC_TRACKER_QC_ROLES.includes(user.role))
      return back(from,{error:"Only the QC team preparing this booking can reduce its count here."});
    return resizeBooking(fd,user,b,from);
  });
}

export async function pullBack(fd: FormData) {
  return updateOne(fd, pullBackLocked);
}

async function pullBackLocked(fd: FormData) {
  const { user, b, v } = await preparer(fd, true);
  if (user.viewOnly || b.exit_at || b.cancel_at || b.leave_at)
    return back(v, {error:"This booking is closed. Pullback is not allowed after FO clear out."});
  const reason = field(fd, "reason");
  if (!reason || reason.length > 300) return back(v, {error:"Give a reason for pulling the rigs back (up to 300 characters)."});
  const ids = fd.getAll("returnRig").map(String);
  const allRigs = rigList(b);
  const selected = new Set(ids);
  if (!ids.length || selected.size !== ids.length || ids.some(id => !allRigs.includes(id)))
    return back(v, {error:"Select one or more rigs from this ticket. Refresh if the allocation changed."});
  if (fd.has("reduceCount")) {
    if (v !== "qc" || !QC_TRACKER_QC_ROLES.includes(user.role) || field(fd,"reduceCount") !== "yes" ||
        fd.has("returnVersion") || fd.has("physicalReturn"))
      return back(v,{error:"Only QC can reduce unissued reservations during pullback."});
    return resizeBooking(fd,user,b,"qc",true);
  }
  const remaining = allRigs.filter(id => !selected.has(id));
  if (b.issued_at || b.issue_batch || fd.has("returnVersion") || fd.has("physicalReturn")) {
    if (b.handover_owner && pendingSwaps(b).length) return back(v,{error:"Release the replacement handover before pulling back another rig."});
    const im = field(fd, "from") === "im";
    const roles = im ? QC_TRACKER_IM_ROLES : QC_TRACKER_QC_ROLES;
    if (v !== (im ? "im" : "qc") || !roles.includes(user.role) || !canReturnIssued(b) ||
        field(fd, "returnVersion") !== returnVersion(b))
      return back(v, {error:"This checkout changed or was already pulled back. Refresh the ticket."});
    if (field(fd,"physicalReturn") !== "yes") return back(v, {error:"Confirm physical return of all selected rigs."});
    const id = user.personId || (user.role === "admin" ? user.email : "");
    if (!id || !user.email) return back(v, {error:"Use a linked account to receive these rigs."});
    let error;
    try {
      error = await returnIssuedRigs(getStore(), b, {id, name:await whoIs(user), email:user.email}, reason, im ? "im" : "qc", ids);
    } catch (cause) {
      if (cause instanceof Error && cause.message === "Issued rig pullback is not supported on Google Sheets.")
        return back(v, {error:cause.message});
      console.error("QC return failed", cause);
      return back(v, {error:"Could not confirm the return. Refresh and check the ticket and rig custody before retrying."});
    }
    if (error) return back(v, {error});
    revalidatePath(PAGE);
    revalidatePath("/handover/receive");
    const destination = im ? "received into hub stock. QC required" : "returned to QC for reinspection";
    const next = remaining.length ? `Still with ${b.fo_name}: ${remaining.join(", ")}.` : `Preparation reopened for ${b.fo_name}.`;
    return back(v, {ok:`${ids.join(", ")} ${destination}. ${next}`,
      ...(!im && !remaining.length ? {reassignId:b.booking_id} : {})});
  }
  if (!isOpen(b) || !b.rig_ids) return back(v, {error:"No prepared rigs to pull back."});
  if (v === "qc" && b.returned_at) return back(v, {error:"These rigs are replacements, not issued rigs. Update their IC numbers instead."});
  if (field(fd,"allocationVersion") !== allocationVersion(b)) return back(v,{error:"Allocation changed. Refresh before pulling back."});
  const name = await whoIs(user);
  const at = istTimestamp();
  const batch = newId("release");
  const team = v === "im" ? "IM" : "QC";
  const prior = allocationSlots(b);
  const positions: RigSlot[] = prior.length ? prior : allRigs.map(id => ({id,batch:"",reservedAt:b.ready_at}));
  const slots: RigSlot[] = positions.map((slot,index) => {
    const id = slot.returned ? slot.next : slot.id;
    return id && selected.has(id) ? {id,batch:"",returned:`${batch}-${index}`,team} : slot;
  });
  const history = [...reservationHistory(b), {
    batch, reservation:true, checkout:"", receiver:name, team, returnedAt:at, reason, rigs:ids,
  }];
  await save(b, v, {
    release_log: withSlots(history,slots,"reservation-slots"),
    rig_ids: remaining.join(";"), prep_at: remaining.length ? b.prep_at : "", prep_by: remaining.length ? b.prep_by : "", ready_at: "", ready_by: "", hand_at: "", hand_by: "", handover_owner: "", handover_name: "",
    edit_reason: `Rigs pulled back (${ids.join(", ")}) by ${name}: ${reason}`,
    edit_at: at,
  });
  back(v, { ok: `${ids.join(', ')} released from ${b.fo_name}'s booking. ${remaining.length ? `Still reserved: ${remaining.join(', ')}.` : 'Reassign each pulled-back rig.'}` });
}

/* ---------------- IM: reported, handover, issued, clear out, leave ---------------- */

export async function imStep(fd: FormData) {
  return updateOne(fd, imStepLocked);
}

async function imStepLocked(fd: FormData) {
  const step = field(fd, "step");
  // All IM actions, including clear out, require the active IM or admin role.
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  const view = "im";
  if (step === "exit" && user.viewOnly) return back(view, { error: "View-only accounts cannot clear out an FO." });
  const { b } = await loadBooking(view, field(fd, "id"));
  if (b.cancel_at) back(view, { error: "This booking was cancelled." });
  if (step !== "reported" && !b.ready_at) back(view, { error: "The rigs are not marked ready yet. Set them aside and mark ready first." });
  const now = istTimestamp();
  const name = await whoIs(user);

  if (step === "replacement" || step === "releaseReplacement") {
    const owner = handoverOwner(user);
    if (!owner || !QC_TRACKER_IM_ROLES.includes(user.role) || !replacementSend(b) ||
        field(fd,"version") !== swapVersion(b) || (handoverConflict(b,owner) && user.role !== "admin"))
      return back(view,{error:"The replacement changed or is being handled by another IM. Refresh the ticket."});
    if (step === "releaseReplacement") {
      await save(b,view,{handover_owner:"",handover_name:""});
      return back(view,{ok:"Replacement handover released. No rigs issued."});
    }
    if (handoverConflict(b,owner)) return back(view,{error:handoverConflict(b,owner)});
    if (!b.handover_owner) await save(b,view,{handover_owner:owner,handover_name:name});
    redirect(`/handover/send?${new URLSearchParams({qcBooking:b.booking_id})}`);
  }
  if ((step === "exit" || step === "confirm_handover") && pendingSwaps(b).length)
    return back(view,{error:"Issue the reserved replacement before completing handover."});

  if (step === "reported") {
    if (!isOpen(b) || b.hand_at || b.reported_at) back("im", { error: `Already recorded by ${b.reported_by || b.leave_by || "someone else"}.` });
    let linked = b;
    if (!b.fo_id) {
      const id = field(fd, "fo");
      const person = (await getStore().list("people")).find(p => id && p.person_id === id && p.active !== "false" && (p.role === "fo" || p.role === "ifo"));
      if (!person) return back("im", { error: "Select the reporting FO from Manage people before handover." });
      linked = { ...b, fo_id: person.person_id, fo_name: person.name, fo_phone: person.mobile ?? "" };
      if (duplicateVisit((await getStore().list("qc_tracker")).map(row => currentTicket(row)), linked, b.booking_id)) return back("im", { error: "This FO already has an open booking for this business visit." });
    }
    await save(b, view, { ...linked, reported_at: now, reported_by: name });
    back("im", { ok: `${linked.fo_name} reported at ${now.slice(11, 16)}.${b.ready_at ? "" : " Rig preparation is now a priority."}` });
  }
  if (step === "leave") {
    if (b.handover_owner) back("im", { error: "Handover is in progress. Release it before marking leave." });
    if (b.issued_at || b.hand_at) back("im", { error: "The handover has started; FO on leave can't be recorded now." });
    await save(b, view, { leave_at: now, leave_by: name });
    back("im", { ok: `${b.fo_name} marked on leave.` });
  }
  if (step === "release") {
    if (!isOpen(b) || !b.handover_owner || (b.handover_owner !== handoverOwner(user) && user.role !== "admin"))
      return back("im", { error: "Only the assigned IM or an admin can release an open handover." });
    await save(b, view, { handover_owner: "", handover_name: "", hand_at: "", hand_by: "" });
    return back("im", { ok: `Handover released for ${b.fo_name}. No assets issued.` });
  }
  if (step === "verifyRecipient") {
    if (user.viewOnly || !isOpen(b) || !b.reported_at || b.issue_batch || handoverConflict(b, handoverOwner(user)) ||
        field(fd, "previousFo") !== b.fo_id || (b.fo_id && field(fd, "fo") !== b.fo_id)) {
      return back("im", { error: "Ticket changed or unavailable. Refresh before verifying the recipient." });
    }
    const person = (await getStore().list("people")).find(p => p.person_id === field(fd, "fo"));
    if (!person || !activeFieldPerson(person) || matchesBookedOfficer(b, person) ||
        (b.fo_id && field(fd, "currentName") !== person.name.trim())) {
      return back("im", { error: "Check the current active FO or IFO before confirming." });
    }
    const linked = { fo_id: person.person_id, fo_name: person.name, fo_phone: person.mobile ?? "" };
    if (!b.fo_id && duplicateVisit((await getStore().list("qc_tracker")).map(row => currentTicket(row)), { ...b, ...linked }, b.booking_id))
      return back("im", { error: "This FO already has an open booking for this business visit." });
    await save(b, view, { ...linked, edit_at: now, edit_reason: `Recipient verified by ${name}: ${b.fo_name} → ${person.name}` });
    return back("im", { ok: `Recipient verified: ${person.name}. Open Assets handover to continue.` });
  }
  if (step === "handover" || step === "correctRecipient") {
    const correct = step === "correctRecipient";
    if (correct && (user.viewOnly || !needsQc(b) || !b.fo_id || b.issue_batch))
      return back("im", {error:"This ticket cannot be corrected here."});
    if (!b.reported_at) back("im", { error: "Record FO reported first." });
    if (!b.ready_at) back("im", { error: "The rigs are not marked ready yet." });
    if (!isOpen(b) || b.issue_batch) back("im", { error: `Handover was already started by ${b.hand_by || "someone else"}.` });
    if (!correct && !(await getStore().list("people")).some(p => matchesBookedOfficer(b, p)))
      return back("im", { error: "Verify the recipient on this ticket before handover." });
    if (!needsQc(b)) {
      // No rigs to send: nothing goes through the Send window, so the handover also completes the issue.
      await save(b, view, { hand_at: now, hand_by: name, issued_at: now, issued_by: name, issue_batch: "" });
      return back("im", { ok: `Items issued to ${b.fo_name}.`, ticket: b.booking_id });
    }
    const owner = handoverOwner(user);
    if (!owner) return back("im", { error: "Sign in with your IM account to start handover." });
    const conflict = handoverConflict(b, owner);
    if (conflict) return back("im", { error: conflict });
    // Keep the reservation through Back and validation errors. Do not stamp completion.
    if (!b.handover_owner || !b.hand_at) {
      await save(b, view, { handover_owner: owner, handover_name: name, hand_at: now, hand_by: name });
    }
    // The rigs are sent in the normal Send window; that send marks the booking "Assets issued" by itself.
    redirect(`/handover/send?${new URLSearchParams({ qcBooking: b.booking_id })}`);
  }
  if (step === "confirm_handover") {
    if (user.viewOnly || !QC_TRACKER_IM_ROLES.includes(user.role) || !name)
      return back(view, { error: "An IM or admin must confirm physical handover." });
    if (!b.issued_at || b.leave_at || b.exit_at)
      return back(view, { error: "Only issued tickets awaiting clear out can be confirmed." });
    if (b.confirmed_at) return back(view, { error: "Assets handover was already confirmed. Refresh the ticket." });
    if (field(fd, "issuedAt") !== b.issued_at || field(fd, "foId") !== b.fo_id || field(fd, "batch") !== b.issue_batch)
      return back(view, { error: "The issue details changed. Refresh and check the FO before confirming." });
    await save(b, view, { confirmed_at: now, confirmed_by: name });
    console.info(JSON.stringify({event: "qc_physical_handover_confirmed"}));
    return back(view, { ok: `Assets handover confirmed for ${b.fo_name}.` });
  }
  if (step === "exit") {
    if (!b.issued_at) back(view, { error: "Assets were not issued yet." });
    if (b.exit_at) back(view, { error: `Already cleared out by ${b.exit_by || "someone else"}.` });
    if (!b.confirmed_at || b.leave_at) return back(view, { error: "IM must confirm assets handover before FO clear out." });
    await save(b, view, { exit_at: now, exit_by: name });
    back(view, { ok: `${b.fo_name} cleared out. Receive the returned rigs on Receive items as usual.` });
  }
  back("im", { error: "Unknown step." });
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

    const startMin = parseClock(r.startRaw);
    if (startMin === undefined) problems.push(r.startRaw ? `Can't read business start time "${r.startRaw}"` : "Business start time is empty");
    const rowDay = parseDay(r.dateRaw) ?? day;
    const { foOptions, icOptions } = sheetPicks(r.fo, r.ic, cityRoster(fos, hubs, hub?.hub_id ?? ""), ics);
    const place = places[i];

    rows.push({
      key: `r${i}`,
      line: r.line,
      business: r.business,
      city: r.city,
      hubId: hub?.hub_id ?? "",
      cityKey: bookingCityKey(cityOfHub(hub)),
      hubName: hub?.name ?? "",
      location: r.location,
      mapPoint: place && "latLng" in place ? place.latLng : undefined,
      mapError: !r.location ? "Location missing in sheet" : !place ? "Could not read this Maps link" : undefined,
      rigs: Number.isSafeInteger(rigs) && rigs >= 0 ? rigs : 0,
      ...(!Number.isSafeInteger(rigs) || rigs < 0 ? { rigInput: r.rigsRaw } : {}),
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
  const [all, people, users, hubs] = await Promise.all([store.list("qc_tracker").then(rows => rows.map(row => currentTicket(row))), store.list("people"), store.list("users"), store.list("hubs")]);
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
      const localFos = cityRoster(eligibleFos, hubs, r.hubId);
      const { foOptions, icOptions } = sheetPicks(
        String(r.sheetFo ?? r.foOptions.map(p => p.label).join(",")),
        String(r.sheetIc ?? r.icOptions.map(p => p.label).join(",")), localFos, ics);
      const chosen = r.foConfirmed === true
        ? [...new Set(r.foIds.map(String))].map(value => ({ value, label: "" })) : foOptions;
      if (!chosen.length) throw new RowError("Choose at least one FO");
      if (chosen.length !== r.foIds.length || chosen.some((p, i) => !p.value || p.value !== r.foIds[i] || !localFos.some(f => f.person_id === p.value))) {
        throw new RowError("Choose and confirm an active FO from this city.");
      }
      const icPicked = r.icConfirmed === true ? [...new Set(r.icNames.map(String))] : icOptions.map(p => p.value || p.label);
      if (r.icConfirmed && icPicked.some(name => !ics.includes(name))) throw new RowError("Choose an IC from the current Ops list.");
      if (!icPicked.length) throw new RowError("Choose at least one Ops in-charge");
      if (!validRigTotal(r.rigs, chosen.length) || r.rigInput !== undefined)
        throw new RowError(`Enter a whole rig count from 0 to ${MAX_RIGS_PER_BOOKING * chosen.length}.`);
      const shares = splitRigs(r.rigs, chosen.length);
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
        const f = await bookingFields(one, "ops", undefined, (error) => { throw new RowError(error); }, fd);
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
