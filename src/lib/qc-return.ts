import { newId } from "./new-id";
import { canReturnIssued } from "./qc-cycle";
import { isOpen, rigList } from "./qc-tracker";
import type { Item, ItemEvent, QcBooking, QcCheck, Row } from "./schema";
import type { Store } from "./store/store";
import { istTimestamp } from "./time";
import { issuedBatches, recoverPartialReturns, releasesOnly, slotLog, slotsOf, type RigSlot } from "./qc-swaps";

// Each receipt invalidates the pre-checkout result. Derive one check per
// movement so a retried transaction cannot generate extra inspection records.
export function returnChecks(events: Row[]) {
  return events.map((e) => ({
    check_id: `qc-return-${e.event_id}`,
    item_id: e.item_id,
    recorded_at: e.recorded_at,
    recorded_by: e.recorded_by,
    recorded_by_name: e.to_person,
    qc_status: "qc_pending",
    comment: e.note,
  }));
}

// Validate against the checkout itself, not just the holder: the same FO can
// receive the same rig again while an older ticket still awaits clear out.
export function stillIssued(item: Row | undefined, event: Row | undefined, fo: string, batch: string) {
  return item?.item_type === "rig" && sameCheckout(item, event, fo, batch);
}

function sameCheckout(item: Row | undefined, event: Row | undefined, fo: string, batch: string) {
  return (
    !!item &&
    !!event &&
    item.current_holder === fo &&
    (item.status === "with_fo" || item.status === "traveling") &&
    event.status_after === item.status &&
    event.item_id === item.item_id &&
    event.event_id === item.last_event_id &&
    event.action === "check_out" &&
    event.to_id === fo &&
    event.batch_id === batch &&
    event.hub === item.current_hub
  );
}

export type HeldAccessory = { id: string; type: string };

export async function heldAccessories(store: Store, tickets: QcBooking[], checks: QcCheck[], inventory?: Item[]) {
  const held = new Map<string, HeldAccessory[]>();
  const reopened = new Map(tickets.filter(b => isOpen(b) && b.returned_at && !b.issue_batch && b.fo_id)
    .map(b => [b.booking_id, b]));
  if (!reopened.size) return held;

  // Pullback clears issue_batch and later edits can replace edit_reason. The
  // automatic return checks retain the checkout reference for each pullback.
  const byBatch = new Map<string, QcBooking>();
  for (const check of checks) {
    if (!check.check_id?.startsWith("qc-return-")) continue;
    const match = /^QC pullback for ([^,]+), checkout ([^:\s]+): /.exec(check.comment);
    if (!match) continue;
    const ticket = reopened.get(match[1]);
    if (ticket) byBatch.set(match[2], ticket);
  }
  if (!byBatch.size) return held;
  const events = await store.events({ batchIds: [...byBatch.keys()], actions: ["check_out"] });
  if (!events.length) return held;
  const items = new Map((inventory ?? await store.list("items")).map(item => [item.item_id, item]));
  for (const event of events) {
    const ticket = byBatch.get(event.batch_id);
    const item = items.get(event.item_id);
    if (!ticket || !item || item.item_type === "rig" ||
        !sameCheckout(item, event, ticket.fo_id, event.batch_id)) continue;
    const list = held.get(ticket.booking_id) ?? [];
    list.push({ id: item.item_id, type: item.item_type || "sd_card" });
    held.set(ticket.booking_id, list);
  }
  return held;
}

export async function returnIssuedRigs(
  store: Store,
  b: QcBooking,
  actor: { id: string; name: string; email: string },
  reason: string,
  destination: "qc" | "im" = "qc",
  ids = rigList(b),
) {
  if (!canReturnIssued(b)) return "This ticket is no longer eligible for pullback.";
  const selected = new Set(ids);
  const remaining = rigList(b).filter(id => !selected.has(id));
  if (!ids.length || selected.size !== ids.length || remaining.length + ids.length !== rigList(b).length)
    return "Choose rigs from this checkout.";
  const items = await store.getItemsByIds(ids);
  const events = await store.getEventsByIds(ids.map((id) => items.get(id)?.last_event_id || ""));
  const checkouts = new Map(events.map((e) => [e.item_id, e]));
  const batches = issuedBatches(b);
  const changed = ids.filter(
    (id) =>
      items.get(id)?.item_id !== id || !stillIssued(items.get(id), checkouts.get(id), b.fo_id, batches.get(id)!),
  );
  if (changed.length) return `No longer with this checkout: ${changed.join(", ")}. Nothing was returned.`;

  const now = istTimestamp();
  const returnBatches = new Map([...new Set(ids.map(id => batches.get(id)!))].map(batch => [batch, newId("b")]));
  const returns: ItemEvent[] = ids.map((id) => ({
    event_id: newId("e"),
    batch_id: returnBatches.get(batches.get(id)!)!,
    item_id: id,
    action: "receive",
    status_after: destination === "im" ? "in_stock" : "with_qc",
    from_id: b.fo_id,
    from_person: b.fo_name,
    from_hub: items.get(id)!.current_hub,
    to_id: actor.id,
    to_person: actor.name,
    hub: b.hub,
    recorded_by: actor.email,
    occurred_at: now,
    recorded_at: now,
    note: `QC pullback for ${b.booking_id}, checkout ${batches.get(id)}: ${reason}`,
  }));
  const custody = returns.map((e) => ({
    ...items.get(e.item_id)!,
    status: e.status_after,
    current_holder: destination === "im" ? "" : actor.id,
    current_hub: b.hub,
    sub_team: "",
    last_event_id: e.event_id,
    updated_at: now,
  }));
  const reset = {
    rig_ids: "",
    prep_at: "",
    prep_by: "",
    ready_at: "",
    ready_by: "",
    handover_owner: "",
    handover_name: "",
    hand_at: "",
    hand_by: "",
    issued_at: "",
    issued_by: "",
    issue_batch: "",
    confirmed_at: "",
    confirmed_by: "",
  };
  const oldSlots = b.returned_at && rigList(b).length < Number(b.rigs) && !slotsOf(b).length
    ? slotsOf(recoverPartialReturns([b],await store.list("qc_checks"))[0]) : slotsOf(b);
  const current: RigSlot[] = oldSlots.length ? oldSlots : rigList(b).map(id => ({id, batch:b.issue_batch}));
  const slots: RigSlot[] = current.map(slot => !slot.returned && selected.has(slot.id)
    ? {...slot, team:destination === "im" ? "IM" : "QC", returned:returns.find(e => e.item_id === slot.id)!.event_id} : slot);
  const reopened = {
    ...b,
    ...(remaining.length ? {rig_ids: remaining.join(";")} : reset),
    returned_at: now,
    release_log: slotLog(b, slots.length === Number(b.rigs) ? slots : []),
    updated_at: now,
    edit_at: now,
    edit_count: String((Number(b.edit_count) || 0) + 1),
    edit_reason: `Returned to ${destination === "im" ? "IM stock" : "QC"} (${ids.join(", ")}) by ${actor.name}, checkout ${[...returnBatches.keys()].join(", ")}: ${reason}`,
  };
  await store.commitQcReturn(returns, custody, reopened, b);
}

export type ReturnCycle = {
  batch: string;
  checkout: string;
  receiver: string;
  team?: "IM" | "QC" | "Ops";
  reservation?: true;
  returnedAt: string;
  reason: string;
  rigs: string[];
};

// Reservations have no custody event. Keep the history on the same row as the
// allocation, without changing returned_at (which affects expiry and checkout).
export function reservationHistory(b: QcBooking): ReturnCycle[] {
  if (b.release_log) return releasesOnly(b) as ReturnCycle[];
  // Older tickets only retained the most recent edit. Never guess a missing actor.
  const last = /^Rigs pulled back \((IC-\d+(?:, IC-\d+)*)\) by ([^:\n]+): ([\s\S]+)$/.exec(b.edit_reason ?? '');
  if (!last || !Number.isFinite(Date.parse(b.edit_at))) return [];
  return [{batch:`legacy-${b.booking_id}`, reservation:true, checkout:'', rigs:last[1].split(', '),
    receiver:last[2], reason:last[3], returnedAt:b.edit_at}];
}

// The tracker already caches QC checks. Each reset preserves the original note
// even if a receipt note changes, and its key points directly to one event.
export async function returnHistory(store: Store, ticket: string): Promise<ReturnCycle[]> {
  const prefix = `QC pullback for ${ticket}, checkout `;
  const [tickets, checks] = await Promise.all([store.list("qc_tracker"),store.list("qc_checks")]);
  const booking = tickets.find(b => b.booking_id === ticket);
  const releases = booking ? reservationHistory(booking) : [];
  const notes = new Map<string, string>();
  for (const check of checks) {
    if (check.check_id?.startsWith("qc-return-") && check.comment?.startsWith(prefix)) {
      notes.set(check.check_id.slice("qc-return-".length), check.comment.slice(prefix.length));
    }
  }
  const events = notes.size ? await store.getEventsByIds([...notes.keys()]) : [];
  const cycles = new Map<string, ReturnCycle>();
  for (const event of events) {
    const note = notes.get(event.event_id);
    if (!note || event.action !== "receive" || !["with_qc", "in_stock"].includes(event.status_after)) continue;
    const separator = note.indexOf(": ");
    if (separator < 1) continue;
    const cycle = cycles.get(event.batch_id) ?? {
      batch: event.batch_id,
      checkout: note.slice(0, separator),
      ...(event.status_after === "in_stock" ? { team: "IM" as const } : {}),
      receiver: event.to_person || event.to_id,
      returnedAt: event.recorded_at,
      reason: note.slice(separator + 2),
      rigs: [] as string[],
    };
    cycle.rigs.push(event.item_id);
    cycles.set(event.batch_id, cycle);
  }
  return [...cycles.values(), ...releases].reverse().sort((a, b) => Date.parse(b.returnedAt) - Date.parse(a.returnedAt));
}
