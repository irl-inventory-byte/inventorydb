import type { QcBooking } from './schema';
import { isOpen, reportingCutoff, rigList } from './qc-tracker';
import { istTimestamp } from './time';
import { needsReassignment, returnedSlots } from './qc-swaps';

const LEGACY_EXPIRY_REASON = 'Auto-cancelled: unissued 24 hours after scheduled reporting';
export const EXPIRY_REASON = 'Auto-cancelled: not issued by midnight IST at the end of the scheduled reporting day';
export function autoCancelled(b: QcBooking) {
  return !!b.cancel_at && b.cancel_by === 'System' &&
    (b.cancel_reason === EXPIRY_REASON || b.cancel_reason === LEGACY_EXPIRY_REASON);
}

// A physical return after midnight must not immediately expire the reopened ticket.
// Keep the scheduled reporting time and actual FO arrival for the existing reports.
export function ticketCutoff(b: QcBooking) {
  const scheduled = reportingCutoff(b.report_at);
  return b.returned_at ? Math.max(scheduled, reportingCutoff(b.returned_at)) : scheduled;
}

export function canReturnIssued(b: QcBooking) {
  const ids = rigList(b);
  return !!(b.issued_at && b.issue_batch && b.fo_id && b.hub) && !b.exit_at && !b.leave_at && !b.cancel_at &&
    ids.length > 0 && (ids.length === Number(b.rigs) || (!!b.returned_at && ids.length < Number(b.rigs))) && new Set(ids).size === ids.length;
}

export function returnVersion(b: QcBooking) {
  return JSON.stringify([b.booking_id, b.issue_batch, b.issued_at, b.fo_id, b.rig_ids, b.hub]);
}

export function expired(b: QcBooking, now = Date.now()) {
  return isOpen(b) && !b.issue_batch && now >= ticketCutoff(b);
}

// Keep an active IM start across resumes. Discard orphaned starts from older tickets.
export function currentTicket(b: QcBooking, now = Date.now()): QcBooking {
  const ticket = b.hand_at && !b.handover_owner && !b.issued_at && !b.issue_batch ? {...b, hand_at:'', hand_by:''} : b;
  if (!expired(ticket, now)) return ticket;
  const at = istTimestamp(new Date(ticketCutoff(b)));
  return {...ticket, handover_owner:'', handover_name:'', hand_at:'', hand_by:'', cancel_at:at, cancel_by:'System', cancel_reason:EXPIRY_REASON, updated_at:at};
}

export function canIssue(b: QcBooking) {
  return isOpen(b) && !b.issue_batch && !expired(b) && !!b.reported_at && !!b.fo_id && !!b.ready_at &&
    Number(b.rigs) > 0 && rigList(b).length === Number(b.rigs);
}

// Tracker actions, expiry and Send can load through separate Next server bundles.
const shared = globalThis as typeof globalThis & { qcUpdates?: Map<string, Promise<void>> };
const updates = shared.qcUpdates ??= new Map();
export async function withBooking<T>(id: string, action: () => Promise<T>): Promise<T> {
  const prior = updates.get(id) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  updates.set(id, turn);
  await prior;
  try { return await action(); }
  finally {
    release();
    if (updates.get(id) === turn) updates.delete(id);
  }
}

// Always acquire overlapping batches in the same order.
export function withBookings(ids: Set<string>, action: () => Promise<void>) {
  return [...ids].sort().reduceRight<() => Promise<void>>((next,id) => () => withBooking(id,next), action)();
}

// A reservation is not an issue. Identify the signed-in account, never the
// editable sender or a display name (two IMs may have the same name).
export function handoverOwner(user: {email?: string | null; viewOnly?: boolean}) {
  return user.viewOnly ? '' : user.email?.trim().toLowerCase() ?? '';
}
export function handoverConflict(b: QcBooking, owner: string) {
  return b.handover_owner && b.handover_owner !== owner
    ? `Handover in progress by ${b.handover_name || 'another IM'}. Only that person can finish it.` : '';
}

// An unissued reservation belongs to one QC cycle only. A later failure or
// return to QC invalidates that rig even when a subsequent check passes again.
// Never rewrite issued tickets: their IC numbers belong to the historical FO.
export function currentAllocations(rows: QcBooking[], checks: {item_id:string; recorded_at:string; qc_status:string}[], now = Date.now()) {
  const reset = new Map<string,number>();
  for (const c of checks) {
    if (c.qc_status !== 'fail' && c.qc_status !== 'qc_pending') continue;
    const at = Date.parse(c.recorded_at);
    if (at > (reset.get(c.item_id) ?? 0)) reset.set(c.item_id, at);
  }
  return rows.map(row => {
    const b = currentTicket(row, now);
    if (!isOpen(b) || b.issue_batch || !b.ready_at || !b.rig_ids) return b;
    const approved = Date.parse(b.ready_at);
    const ids = rigList(b);
    const kept = ids.filter(id => !((reset.get(id) ?? 0) > approved));
    if (kept.length === ids.length) return b;
    return {...b, rig_ids:kept.join(';'), ready_at:'', ready_by:'', handover_owner:'', handover_name:'', hand_at:'', hand_by:''};
  });
}

export function allocationVersion(b: QcBooking) {
  return JSON.stringify([b.booking_id, b.fo_id, b.fo_name, b.hub, b.report_at, b.rigs, b.rig_ids, b.ready_at, b.updated_at]);
}

// Arrival is independent of preparation. A count edit must never change custody
// or repurpose a ticket reopened for replacement after a physical return.
export function canResizeBooking(b: QcBooking) {
  return isOpen(b) && !expired(b) && !b.handover_owner && !b.hand_at && !b.issue_batch &&
    !b.confirmed_at && !b.returned_at && Number(b.rigs) > 0;
}

export function canReassign(b: QcBooking) {
  return isOpen(b) && !expired(b) && !b.issue_batch && !b.handover_owner && !b.hand_at &&
    !!b.fo_id && !!b.hub && Number(b.rigs) > 0 && !returnedSlots(b).length && !needsReassignment(b) && rigList(b).length <= Number(b.rigs);
}
