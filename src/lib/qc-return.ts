import { newId } from "./new-id";
import { canReturnIssued } from "./qc-cycle";
import { isOpen, rigList } from "./qc-tracker";
import type { Item, ItemEvent, QcBooking, QcCheck, Row } from "./schema";
import type { Store } from "./store/store";
import { istTimestamp } from "./time";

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
  const changed = ids.filter(
    (id) =>
      items.get(id)?.item_id !== id || !stillIssued(items.get(id), checkouts.get(id), b.fo_id, b.issue_batch),
  );
  if (changed.length) return `No longer with this checkout: ${changed.join(", ")}. Nothing was returned.`;

  const now = istTimestamp();
  const batch = newId("b");
  const note = `QC pullback for ${b.booking_id}, checkout ${b.issue_batch}: ${reason}`;
  const returns: ItemEvent[] = ids.map((id) => ({
    event_id: newId("e"),
    batch_id: batch,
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
    note,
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
  const reopened = {
    ...b,
    ...(remaining.length ? {rig_ids: remaining.join(";")} : reset),
    returned_at: now,
    updated_at: now,
    edit_at: now,
    edit_count: String((Number(b.edit_count) || 0) + 1),
    edit_reason: `Returned to ${destination === "im" ? "IM stock" : "QC"} (${ids.join(", ")}) by ${actor.name}, checkout ${b.issue_batch}: ${reason}`,
  };
  await store.commitQcReturn(returns, custody, reopened, b);
}

export type ReturnCycle = {
  batch: string;
  checkout: string;
  receiver: string;
  team?: "IM";
  returnedAt: string;
  reason: string;
  rigs: string[];
};

// The tracker already caches QC checks. Each reset preserves the original note
// even if a receipt note changes, and its key points directly to one event.
export async function returnHistory(store: Store, ticket: string): Promise<ReturnCycle[]> {
  const prefix = `QC pullback for ${ticket}, checkout `;
  const notes = new Map<string, string>();
  for (const check of await store.list("qc_checks")) {
    if (check.check_id?.startsWith("qc-return-") && check.comment?.startsWith(prefix)) {
      notes.set(check.check_id.slice("qc-return-".length), check.comment.slice(prefix.length));
    }
  }
  if (!notes.size) return [];
  const events = await store.getEventsByIds([...notes.keys()]);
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
  return [...cycles.values()].reverse().sort((a, b) => Date.parse(b.returnedAt) - Date.parse(a.returnedAt));
}
