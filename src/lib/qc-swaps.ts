import type { QcBooking, QcCheck } from "./schema";
import { activeBooking, isOpen, rigList } from "./qc-tracker";

// rig_ids contains only actual custody while a ticket is issued. Keep the
// returned positions, reservations and checkout for each remaining rig in
// a tagged entry beside the existing reservation releases on the same row.
export type RigSlot = {
  id: string;
  batch: string;
  returned?: string;
  team?: "IM" | "QC";
  next?: string;
  reservedAt?: string;
  reservedBy?: string;
};
type SlotState = { kind: "rig-slots" | "reservation-slots"; slots: RigSlot[] };
function isState(entry: unknown): entry is SlotState {
  return !!entry && typeof entry === "object" && "kind" in entry &&
    (entry.kind === "rig-slots" || entry.kind === "reservation-slots");
}
function entries(b: QcBooking): unknown[] {
  return b.release_log ? JSON.parse(b.release_log) : [];
}
export function releasesOnly(b: QcBooking) {
  return entries(b).filter(entry => !isState(entry));
}
export function slotsOf(b: QcBooking): RigSlot[] {
  if (!b.release_log || !b.returned_at) return [];
  const state = entries(b).find(isState);
  return state?.kind === "rig-slots" ? state.slots : [];
}
export function slotLog(b: QcBooking, slots: RigSlot[], kind: SlotState["kind"] = "rig-slots") {
  return withSlots(releasesOnly(b),slots,kind);
}
export function withSlots(history: unknown[], slots: RigSlot[], kind: SlotState["kind"]) {
  const log = [...history];
  if (slots.length) log.push({kind, slots});
  return log.length ? JSON.stringify(log) : "";
}

// An unissued replacement is already part of rig_ids, not a second checkout.
// Only display its mapping while the same allocation is still in effect.
export function reservedIds(slots: RigSlot[]) {
  return slots.flatMap(s => s.returned ? (s.next ? [s.next] : []) : [s.id]);
}
export function allocationSlots(b: QcBooking): RigSlot[] {
  if (!activeBooking(b) || !b.release_log) return [];
  const state = entries(b).find(isState);
  if (!state) return [];
  if (state.kind === "rig-slots") return b.returned_at ? state.slots : [];
  if (!isOpen(b) || b.issue_batch || state.slots.length > Number(b.rigs) ||
      reservedIds(state.slots).join(";") !== rigList(b).join(";")) return [];
  return state.slots;
}
export function needsReassignment(b: QcBooking) {
  return allocationSlots(b).some(s => s.returned && !s.next);
}

// Old partial returns only kept the remaining IDs. Recover missing positions
// from the automatic return checks, never from a name, a date or an edit note.
export function recoverPartialReturns(rows: QcBooking[], checks: QcCheck[]) {
  const missing = new Map<string, RigSlot[]>();
  for (const b of rows) {
    if (activeBooking(b) && b.issue_batch && b.returned_at && rigList(b).length < Number(b.rigs) && !slotsOf(b).length)
      missing.set(`${b.booking_id}, checkout ${b.issue_batch}`,[]);
  }
  if (!missing.size) return rows;
  for (const c of checks) {
    if (!c.check_id?.startsWith("qc-return-")) continue;
    const match = /^QC pullback for ([^,]+, checkout ([^:\s]+)): /.exec(c.comment);
    if (!match) continue;
    missing.get(match[1])?.push({id:c.item_id,batch:match[2],returned:c.check_id.slice("qc-return-".length)});
  }
  return rows.map(b => {
    const returned = missing.get(`${b.booking_id}, checkout ${b.issue_batch}`);
    if (!returned?.length) return b;
    const slots = [...rigList(b).map(id => ({id,batch:b.issue_batch})), ...returned];
    if (slots.length !== Number(b.rigs) || new Set(slots.map(s => s.id)).size !== slots.length) return b;
    return {...b,release_log:slotLog(b,slots)};
  });
}

export function invalidReservation(slots: RigSlot[], checks: QcCheck[]) {
  const reserved = new Map(slots.flatMap(s => {
    const id = s.returned ? s.next : s.id;
    return id && s.reservedAt ? [[id, Date.parse(s.reservedAt)] as const] : [];
  }));
  return checks.find(c => (c.qc_status === "fail" || c.qc_status === "qc_pending") &&
    reserved.has(c.item_id) && Date.parse(c.recorded_at) > reserved.get(c.item_id)!)?.item_id;
}
export function issuedBatches(b: QcBooking) {
  const slots = slotsOf(b);
  return new Map(rigList(b).map(id => [id, slots.find(s => !s.returned && s.id === id)?.batch || b.issue_batch]));
}
export function returnedSlots(b: QcBooking) {
  return activeBooking(b) ? slotsOf(b).filter(s => s.returned) : [];
}
export function pendingSwaps(b: QcBooking) {
  return returnedSlots(b).flatMap(s => s.next ? [s.next] : []);
}
export function reservations(b: QcBooking) {
  return [...(isOpen(b) && !b.issue_batch ? rigList(b) : []), ...pendingSwaps(b)];
}
export function swapVersion(b: QcBooking) {
  return JSON.stringify([b.booking_id,b.fo_id,b.hub,b.rigs,b.issue_batch,b.rig_ids,b.updated_at,
    allocationSlots(b).map(s => [s.id,s.batch,s.returned,s.next])]);
}

// Present only reserved replacements to the normal IM Send form. The projection
// is never stored: the original booking is merged at commit, under its lock.
export function replacementSend(b: QcBooking): QcBooking | undefined {
  const ids = pendingSwaps(b);
  if (!b.issued_at || !b.issue_batch || !ids.length || !b.reported_at ||
      rigList(b).length + ids.length > Number(b.rigs)) return;
  return {...b, rig_ids:ids.join(";"), rigs:String(ids.length), issued_at:"", issue_batch:"",
    issued_by:"", confirmed_at:"", confirmed_by:"", ready_at:b.updated_at};
}

export function mergeReplacement(b: QcBooking, batch: string, at: string, by: string) {
  const slots = slotsOf(b).map(s => s.next ? {id:s.next, batch} : s);
  const ids = slots.filter(s => !s.returned).map(s => s.id);
  if (!batch || ids.length !== rigList(b).length + pendingSwaps(b).length || new Set(ids).size !== ids.length)
    throw new Error("Replacement checkout does not match the ticket.");
  return {...b, rig_ids:ids.join(";"), release_log:slotLog(b,slots),
    issued_at:at, issued_by:by, issue_batch:batch, updated_at:at,
    handover_owner:"", handover_name:"", confirmed_at:"", confirmed_by:"",
    swapBatch:b.issue_batch, swapRigs:b.rig_ids, swapLog:b.release_log, swapOwner:b.handover_owner || ""};
}
