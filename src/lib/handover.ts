import { displayName } from "./actors";
import { rigHomeHub } from "./rig-hub";
import { isDemoRigManager, sendableToRsm } from "./rsm";
import type { Hub, Item, ItemEvent, Person, Role, Status } from "./schema";

export interface HandoverContext {
  hubs: Hub[];
  people: Person[];
  actorPersonId: string; // who did the handover: an IM's person_id, or an admin's email
  by: string; // signed-in email, always saved as recorded_by
  now: string; // IST timestamp taken when the form is saved, used for every event in the batch
  newId: (prefix: string) => string;
  /** Role of the person sending (an admin's email counts as "admin"). Sends only. */
  senderRole?: Role | "admin";
  /** Latest QC result per rig: "qc_pending" | "pass" | "fail". Sends only. */
  qcStatus?: ReadonlyMap<string, string>;
  /** Only the QC → IM label station checks out from shared QC custody. */
  qcTeamCheckout?: boolean;
  /** The signed-in login's role (an admin acting as an IM is still an admin here). Sends to an RSM need it. */
  loginRole?: Role;
}

export interface HandoverPlan {
  events: ItemEvent[];
  items: Item[];
  errors: string[];
  mismatch?: string;
}

export interface SendInput {
  fromHub: string; // hub_id the cards are being sent from; every card must be in stock there
  recipient?: string; // person_id of who the cards are handed to. Required unless internalName is set
  internalName?: string; // a typed name for the "Internal" category, used instead of recipient
  toHub: string; // hub_id of the location the cards are going to. Always required
  note: string;
  // Only meaningful when sending to the "rig" role: "rig" | "productivity" — chosen on the Send form
  // each time, since the same person can send to either team on different days (not a fixed property
  // of the person). Saved on the item itself; cleared once it moves on to anything else.
  subTeam?: "rig" | "productivity";
}

// What a card becomes when an IM hands it to someone of each role.
const SEND_STATUS: Partial<Record<Role, Status>> = {
  im: "pending",
  ifo: "traveling",
  fo: "with_fo",
  rig: "with_rig",
  internal: "pending", // a listed internal person works like an IM: they receive it at that hub
  qc: "pending_qc", // the QC team member must receive it (then: with QC team)
  hardware: "pending_hardware", // the hardware team member must receive it (then: with hardware team)
  rsm: "pending_rsm", // demo rigs: the RSM must receive it (then: with RSM). See lib/rsm.ts
};

// QC and hardware teams send the rigs they are holding, not stock from a hub.
const HELD_BY: Partial<Record<Role, Status>> = { qc: "with_qc", hardware: "with_hardware", rsm: "with_rsm" };

const QC_WORD: Record<string, string> = { qc_pending: "QC pending", pass: "Pass", fail: "Fail", repaired: "Repaired" };

// Ready for the field: QC passed, or repaired by the hardware team.
const READY_FOR_FIELD = new Set(["pass", "repaired"]);

/**
 * RIG ROUTE (SD cards are not affected):
 *   IM → QC team                    always
 *   IM → FO or IFO                  only when the rig is QC passed or repaired by hardware
 *   QC team → IM                    only when QC is Pass
 *   QC team → hardware team         only when QC is Fail
 *   QC team → another QC person     always (a transfer, no QC result)
 *   hardware team → IM              after repair (the rig is then "Repaired · Ready for field")
 *   hardware team → QC team         always (e.g. send back for re-QC after repair)
 *   hardware team → hardware team   a transfer to another hardware person (no repair recorded)
 * Nothing else is allowed for a rig. Returns the error messages, if any.
 */
function rigRouteErrors(
  targets: Item[],
  senderRole: Role | "admin",
  to: Role | "internal",
  qcStatus: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  const rigs = targets.filter((t) => t.item_type === "rig");
  const cards = targets.filter((t) => t.item_type !== "rig");
  const qc = (t: Item) => qcStatus.get(t.item_id) || "qc_pending";
  const named = (list: Item[]) => list.map((t) => `${t.item_id} (${QC_WORD[qc(t)] ?? qc(t)})`);

  if (to === "rsm" && cards.length) {
    errors.push(`Only demo rigs can be sent to an RSM. Not rigs: ${listOf(cards.map((t) => t.item_id))}.`);
  }
  if (cards.length && (to === "qc" || to === "hardware")) {
    errors.push(`Only rigs can be sent to the QC or hardware team. SD cards: ${listOf(cards.map((t) => t.item_id))}.`);
  }
  // Mobiles go between IMs, FOs and IFOs, or to an Internal person — just not to the rig team.
  const mobiles = targets.filter((t) => t.item_type === "mobile");
  if (mobiles.length && to === "rig") {
    errors.push(`Mobiles can be sent only to an IM, FO, IFO and Internal person. Mobiles: ${listOf(mobiles.map((t) => t.item_id))}.`);
  }
  if (!rigs.length) return errors;

  // RSM: back to a demo rig manager, to another RSM, or to QC if faulty (checked in planSend), so no QC rule applies here.
  if (senderRole === "rsm") return errors;

  if (senderRole === "qc") {
    if (to === "im") {
      const notPass = rigs.filter((t) => qc(t) !== "pass");
      if (notPass.length) errors.push(`Only QC-passed rigs can go to an IM: ${listOf(named(notPass))}. Record Pass first, or send a failed rig to the hardware team.`);
    } else if (to === "hardware") {
      const notFail = rigs.filter((t) => qc(t) !== "fail");
      if (notFail.length) errors.push(`Only QC-failed rigs go to the hardware team: ${listOf(named(notFail))}. Record Fail first.`);
    } else if (to === "qc") {
      // QC → QC transfer: hand the rig to another QC person without a result. Always allowed.
    } else {
      errors.push("The QC team can send a rig only to an IM (QC pass), to the hardware team (QC fail) or to another QC person (transfer).");
    }
    return errors;
  }

  if (senderRole === "hardware") {
    if (to !== "im" && to !== "hardware" && to !== "qc") {
      errors.push("The hardware team can send a rig only to an IM (repaired), to the QC team or to another hardware person.");
    }
    return errors;
  }

  // IM (or an admin)
  if (to === "fo" || to === "ifo" || to === "internal" || to === "rsm") {
    const notReady = rigs.filter((t) => !READY_FOR_FIELD.has(qc(t)));
    if (notReady.length) errors.push(`These rigs are not ready to deploy: ${listOf(named(notReady))}. Send them to the QC team first.`);
  } else if (to !== "qc") {
    errors.push(`Rigs can only be sent to the QC team, or to an FO / IFO / internal person / RSM when QC passed or RTD: ${listOf(rigs.map((t) => t.item_id))}.`);
  }
  return errors;
}
// Cards an IM can take back into stock.
const RECEIVABLE = new Set<Status>(["pending", "traveling", "with_fo", "with_rig", "with_internal"]);

const hubName = (ctx: HandoverContext, id: string) => ctx.hubs.find((h) => h.hub_id === id)?.name ?? id;

const listOf = (ids: string[]) => (ids.length > 5 ? `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more` : ids.join(", "));

// Every event is stamped with the moment it is saved. There is no way to enter a different time.
function eventBase(ctx: HandoverContext, note: string) {
  return {
    batch_id: ctx.newId("b"),
    occurred_at: ctx.now,
    recorded_at: ctx.now,
    recorded_by: ctx.by,
    note,
  };
}

/**
 * Send in-stock cards to a person AT a location. Both are always required. The person decides the status
 * (IM = pending, IFO = traveling, FO = with FO, rig = with rig, a typed "Internal" name = with internal).
 * The location is where the cards are recorded, whichever hub the person normally belongs to.
 *
 * Hardware team is team-wide: any hardware person can send any rig that is "With hardware team",
 * even if it was received under another hardware person's name (e.g. that person is absent).
 */
export function planSend(targets: Item[], input: SendInput, ctx: HandoverContext): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  const activeHub = (id: string) => ctx.hubs.some((h) => h.hub_id === id && h.active !== "false");

  // A typed "Internal" name has no row in People, so it's used as-is for the holder and the display
  // name falls back to it automatically (see displayName). Otherwise the recipient must be a real,
  // active person whose role has a status.
  const internalName = (input.internalName ?? "").trim();
  let status: Status | undefined;
  let holder = "";
  let toRole: Role | "internal" | undefined;
  if (internalName) {
    status = "with_internal";
    holder = internalName;
    toRole = "internal";
  } else {
    const recipient = ctx.people.find((p) => p.person_id === input.recipient && p.active !== "false");
    status = recipient && SEND_STATUS[recipient.role];
    holder = recipient?.person_id ?? "";
    toRole = recipient?.role;
    if (!recipient || !status) plan.errors.push("Choose the person the items are going to.");
  }
  // Rig team and Productivity team are the same role and the same hub — only this choice, made on the
  // send form each time, tells them apart (not a fixed property of the person, see SendInput.subTeam).
  if (toRole === "rig" && input.subTeam !== "rig" && input.subTeam !== "productivity") {
    plan.errors.push("Choose Rig team or Productivity team.");
  }
  // QC and hardware teams always work at Bangalore: rigs sent to them go there, whatever was chosen.
  // The same when the QC or hardware team is SENDING (to an IM, to QC or to hardware): it stays at Bangalore.
  const senderAtBangalore = ctx.senderRole === "qc" || ctx.senderRole === "hardware";
  if (toRole === "qc" || toRole === "hardware" || senderAtBangalore) {
    const bangalore = rigHomeHub(ctx.hubs)?.hub_id;
    if (bangalore) input = { ...input, toHub: bangalore };
  }
  const sender = ctx.senderRole ?? "im";
  // DEMO RIGS (lib/rsm.ts): only an admin login or a demo rig manager sends from stock to an RSM. An RSM sends
  // the rigs they hold back to a demo rig manager, straight to another RSM, or to the QC team when the rig is
  // faulty (with a note saying what is wrong). The manager and the other RSM receive at their own hub; QC at
  // Bangalore (above).
  if (toRole === "rsm" && sender !== "rsm" && ctx.loginRole !== "admin" && !isDemoRigManager(ctx.people, ctx.actorPersonId)) {
    plan.errors.push("Only Admin or a demo rig manager can send demo rigs to an RSM.");
  }
  // An RSM returning rigs to a demo rig manager (of any People role): see the status below.
  const rsmToManager = sender === "rsm" && !internalName && !!holder && isDemoRigManager(ctx.people, holder);
  if (sender === "rsm") {
    if (rsmToManager) {
      // Back to a demo rig manager, whatever their role: always allowed.
    } else if (toRole === "rsm" && holder === ctx.actorPersonId) {
      plan.errors.push("Choose another RSM: these demo rigs are already with you.");
    } else if (toRole === "qc") {
      if (!input.note.trim()) plan.errors.push("Sending a demo rig to the QC team is for a faulty rig: say what is wrong in Notes.");
    } else if (toRole !== "rsm" && (holder || internalName)) {
      plan.errors.push("An RSM can send demo rigs only back to a demo rig manager, to another RSM, or to the QC team if faulty.");
    }
    const hubOf = ctx.people.find((p) => p.person_id === holder)?.hub;
    if (toRole !== "qc" && hubOf && activeHub(hubOf)) input = { ...input, toHub: hubOf };
  }
  if (!activeHub(input.toHub)) plan.errors.push("Choose the location the items are going to.");

  const heldStatus = sender === "admin" ? undefined : HELD_BY[sender];
  // Team checkout changes only the holder check, not the required custody status or QC result.
  const sharedQc = ctx.qcTeamCheckout === true && sender === "qc" && toRole === "im";
  const teamWide = sender === "hardware" || sharedQc;

  if (heldStatus) {
    if (internalName) plan.errors.push("Choose a person from the list.");
    const notHeld = targets.filter(
      (t) =>
        t.item_type !== "rig" ||
        t.status !== heldStatus ||
        (!teamWide && t.current_holder !== ctx.actorPersonId),
    );
    if (notHeld.length) {
      const requiredHolder = sharedQc ? "the QC team" : teamWide ? "the hardware team" : "you";
      plan.errors.push(
        `You can only send rigs that are with ${requiredHolder} (receive them first on Receive items). Not with ${teamWide ? "the team" : "you"}: ${listOf(notHeld.map((t) => t.item_id))}.`,
      );
    }
  } else {
    if (!activeHub(input.fromHub)) {
      plan.errors.push("Choose the hub you are sending from.");
    }
    // To an RSM: demo rigs (IC-D…) that are "With internal" may go straight from there (lib/rsm.ts).
    const canGo = (t: Item) => (toRole === "rsm" ? sendableToRsm(t) : t.status === "in_stock");
    const notInStock = targets.filter((t) => !canGo(t)).map((t) => `${t.item_id} (${t.status})`);
    if (notInStock.length) {
      plan.errors.push(
        toRole === "rsm"
          ? `Only in-stock rigs, or demo rigs (IC-D…) with the internal team, can be sent to an RSM. Not these: ${listOf(notInStock)}.`
          : `Only in-stock items can be sent. Not in stock: ${listOf(notInStock)}.`,
      );
    }
  }

  if (toRole && status) {
    plan.errors.push(...rigRouteErrors(targets, sender, toRole, ctx.qcStatus ?? new Map()));
  }

  // Sending from a hub means the cards are in stock there. Choosing the right hub is the fix if they are not.
  const elsewhere = heldStatus
    ? []
    : targets.filter((t) => t.status === "in_stock" && t.current_hub !== input.fromHub);
  if (elsewhere.length && plan.errors.length === 0) {
    plan.errors.push(
      `Not at ${hubName(ctx, input.fromHub)}: ${listOf(elsewhere.map((t) => `${t.item_id} (at ${hubName(ctx, t.current_hub)})`))}. Choose that hub in "Sending from".`,
    );
  }
  if (plan.errors.length || !status) return plan;
  const sendStatus: Status = status;

  const base = eventBase(ctx, input.note.trim());
  for (const item of targets) {
    const hub = input.toHub;
    // A rig checked out to an internal person (e.g. a demo rig) is "With internal", not waiting to be received.
    // An RSM returning a demo rig to a demo rig manager (of any People role): it waits for them to receive it into
    // stock ("Pending receipt").
    const status =
      rsmToManager ? "pending" : item.item_type === "rig" && toRole === "internal" ? "with_internal" : sendStatus;
    // When another team member sends a rig that was with someone else, keep a trace of whose it was.
    const onBehalf =
      heldStatus && item.current_holder && item.current_holder !== ctx.actorPersonId
        ? `Sent on behalf of ${displayName(ctx.people, item.current_holder)}. `
        : "";
    const event: ItemEvent = {
      ...base,
      note: `${onBehalf}${base.note}`.trim(),
      event_id: ctx.newId("e"),
      item_id: item.item_id,
      action: "check_out",
      from_person: displayName(ctx.people, ctx.actorPersonId),
      to_person: displayName(ctx.people, holder),
      from_id: ctx.actorPersonId,
      to_id: holder,
      from_hub: heldStatus ? item.current_hub : input.fromHub,
      hub,
      status_after: status,
    };
    plan.events.push(event);
    plan.items.push({
      ...item,
      status,
      current_hub: hub,
      current_holder: holder,
      // Set only when this send is going to the rig role; cleared for every other destination.
      sub_team: toRole === "rig" ? (input.subTeam ?? "rig") : "",
      last_event_id: event.event_id,
      updated_at: ctx.now,
    });
  }
  return plan;
}

/** Who sent an item that is now waiting to be received (from its send event). */
export interface Sender {
  id: string;
  name: string;
}

/** Statuses where the item's holder is only the person it was sent to, not the one who handed it over. */
export const AWAITING_RECEIVE: ReadonlySet<string> = new Set(["pending", "pending_qc", "pending_hardware", "pending_rsm", "traveling"]);

/**
 * The "From" of a receive: the person who sent the item, so the record reads "Sender → Receiver".
 * Falls back to the item's holder (e.g. an FO handing a card back, or no send found).
 */
function fromOf(item: Item, sentBy: ReadonlyMap<string, Sender> | undefined, ctx: HandoverContext) {
  // Traveling (IFO): the IFO carried it here, so the receive reads "IFO → receiver", not the original sender (user, 2026-12-17).
  const viaIfo = item.status === "traveling" && !!item.current_holder;
  const sender = AWAITING_RECEIVE.has(item.status) && !viaIfo ? sentBy?.get(item.item_id) : undefined;
  if (sender && (sender.id || sender.name)) {
    return { from_id: sender.id, from_person: sender.id ? displayName(ctx.people, sender.id) || sender.name : sender.name };
  }
  return { from_id: item.current_holder, from_person: displayName(ctx.people, item.current_holder) };
}

// QC / hardware team: what they can receive, and what it becomes once received.
const RECEIVE_HELD: Partial<Record<Role, { from: Status; to: Status }>> = {
  qc: { from: "pending_qc", to: "with_qc" },
  hardware: { from: "pending_hardware", to: "with_hardware" },
  rsm: { from: "pending_rsm", to: "with_rsm" }, // only rigs sent to this RSM (see anyoneInTeam below)
};

/** True when this role receives rigs sent to them (QC, hardware) instead of taking items into stock. */
export const receivesHeld = (role: Role | "admin" | undefined) => !!role && role !== "admin" && !!RECEIVE_HELD[role];

/**
 * QC or hardware team member receives rigs. The rig stays at the hub it was sent to and becomes
 * "With QC team" / "With hardware team" under the receiver's name.
 *   QC team:       ANY rig sent to the QC team, whichever QC person was chosen on the send.
 *   Hardware team: ANY rig sent to the hardware team, whichever hardware person was chosen on the send
 *                  (e.g. QC sent it to Manju, Sraj can receive it). It is then with whoever received it.
 */
export function planReceiveHeld(
  targets: Item[],
  input: { note: string; sentBy?: ReadonlyMap<string, Sender> },
  ctx: HandoverContext,
): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  const rule = ctx.senderRole && ctx.senderRole !== "admin" ? RECEIVE_HELD[ctx.senderRole] : undefined;
  if (!rule) {
    plan.errors.push("Only the QC team, hardware team or an RSM can receive rigs this way.");
    return plan;
  }
  const anyoneInTeam = ctx.senderRole === "hardware" || ctx.senderRole === "qc";
  const wrong = targets.filter(
    (t) => t.item_type !== "rig" || t.status !== rule.from || (!anyoneInTeam && t.current_holder !== ctx.actorPersonId),
  );
  if (wrong.length) {
    plan.errors.push(`${ctx.senderRole === "rsm" ? "These are not demo rigs sent to you, or they are already received" : "These rigs were not sent to your team, or are already received"}: ${listOf(wrong.map((t) => t.item_id))}.`);
    return plan;
  }

  const base = eventBase(ctx, input.note.trim());
  for (const item of targets) {
    const event: ItemEvent = {
      ...base,
      event_id: ctx.newId("e"),
      item_id: item.item_id,
      action: "receive",
      ...fromOf(item, input.sentBy, ctx),
      to_person: displayName(ctx.people, ctx.actorPersonId),
      to_id: ctx.actorPersonId,
      from_hub: item.current_hub,
      hub: item.current_hub,
      status_after: rule.to,
    };
    plan.events.push(event);
    // The rig is now with whoever received it (for hardware this may be a different person than was chosen).
    plan.items.push({ ...item, status: rule.to, current_holder: ctx.actorPersonId, sub_team: "", last_event_id: event.event_id, updated_at: ctx.now });
  }
  return plan;
}

/** An IM takes cards back into stock at a hub. `expected` (optional) flags a count mismatch. */
export function planReceive(
  targets: Item[],
  input: { hub: string; note: string; expected?: number; sentBy?: ReadonlyMap<string, Sender> },
  ctx: HandoverContext,
): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  if (!ctx.hubs.some((h) => h.hub_id === input.hub && h.active !== "false")) plan.errors.push("Choose the receiving hub.");
  const wrong = targets.filter((t) => !RECEIVABLE.has(t.status)).map((t) => `${t.item_id} (${t.status})`);
  if (wrong.length) plan.errors.push(`These items are not waiting to be received: ${listOf(wrong)}.`);

  // A card sent to a hub must be received at that hub, otherwise it could silently land in the wrong stock
  // (e.g. 50 sent, only 40 ever show up received, with the other 10 unnoticed in the wrong place). This
  // applies to IM, IFO and the rig team - all hub-to-hub style movements. A card with an FO has no fixed
  // hub (an IM collects it back wherever that FO happens to be), and Internal needs no handshake at all,
  // so neither is locked to a hub.
  const HUB_LOCKED: ReadonlySet<Status> = new Set(["pending", "traveling", "with_rig"]);
  const elsewhere = targets.filter((t) => HUB_LOCKED.has(t.status) && t.current_hub !== input.hub);
  if (elsewhere.length) {
    plan.errors.push(
      `Sent to a different hub: ${listOf(elsewhere.map((t) => `${t.item_id} (to ${hubName(ctx, t.current_hub)})`))}. Receive them at that hub, not ${hubName(ctx, input.hub)}.`,
    );
  }
  if (plan.errors.length) return plan;

  if (input.expected !== undefined && input.expected !== targets.length) {
    plan.mismatch = `Mismatch: expected ${input.expected}, received ${targets.length}.`;
  }
  const note = [plan.mismatch, input.note.trim()].filter(Boolean).join(" ");
  const base = eventBase(ctx, note);
  for (const item of targets) {
    const event: ItemEvent = {
      ...base,
      event_id: ctx.newId("e"),
      item_id: item.item_id,
      action: "receive",
      ...fromOf(item, input.sentBy, ctx),
      to_person: displayName(ctx.people, ctx.actorPersonId),
      to_id: ctx.actorPersonId,
      from_hub: item.current_hub,
      hub: input.hub,
      status_after: "in_stock",
    };
    plan.events.push(event);
    plan.items.push({
      ...item,
      status: "in_stock",
      current_hub: input.hub,
      current_holder: "",
      sub_team: "", // no longer with the rig team once it's back in stock
      last_event_id: event.event_id,
      updated_at: ctx.now,
    });
  }
  return plan;
}
export type HardwareOutcome = "rnd" | "dead";

/**
 * HARDWARE TEAM, on the Send page: instead of sending repaired rigs to an IM, mark the rigs the team holds as
 *   R&D   → status "rnd" (stays with the hardware person who marked it, shown in the R&D tile)
 *   Dead  → status "retired" (no holder, shown in Dead / Retired), the same as "Declared dead" on a rig's page
 * A reason is required. Hardware is team-wide: any hardware person can mark any rig that is
 * With hardware team, even if it was received under another hardware person's name.
 */
export function planHardwareOutcome(
  targets: Item[],
  input: { outcome: HardwareOutcome; reason: string },
  ctx: HandoverContext,
): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  if (ctx.senderRole !== "hardware") {
    plan.errors.push("Only the hardware team can mark rigs as R&D or Dead.");
    return plan;
  }
  if (input.outcome !== "rnd" && input.outcome !== "dead") plan.errors.push("Choose Repaired, R&D or Dead.");
  const reason = input.reason.trim();
  if (!reason) plan.errors.push(input.outcome === "dead" ? "Write why the rig is dead." : "Write why the rig is going to R&D.");
  const notHeld = targets.filter((t) => t.item_type !== "rig" || t.status !== "with_hardware");
  if (notHeld.length) {
    plan.errors.push(`Only rigs that are with the hardware team can be marked. Not with the team: ${listOf(notHeld.map((t) => t.item_id))}.`);
  }
  if (plan.errors.length) return plan;

  const dead = input.outcome === "dead";
  const status: Status = dead ? "retired" : "rnd";
  const holder = dead ? "" : ctx.actorPersonId;
  const base = eventBase(ctx, `${dead ? "Declared dead" : "Moved to R&D"}: ${reason}`);
  for (const item of targets) {
    // Keep a trace of whose rig it was when another team member marks it.
    const onBehalf =
      item.current_holder && item.current_holder !== ctx.actorPersonId
        ? ` (on behalf of ${displayName(ctx.people, item.current_holder)})`
        : "";
    const event: ItemEvent = {
      ...base,
      note: `${base.note}${onBehalf}`,
      event_id: ctx.newId("e"),
      item_id: item.item_id,
      action: dead ? "retire" : "rnd",
      from_person: displayName(ctx.people, ctx.actorPersonId),
      to_person: dead ? "" : displayName(ctx.people, ctx.actorPersonId),
      from_id: ctx.actorPersonId,
      to_id: holder,
      from_hub: item.current_hub,
      hub: item.current_hub,
      status_after: status,
    };
    plan.events.push(event);
    plan.items.push({ ...item, status, current_holder: holder, sub_team: "", last_event_id: event.event_id, updated_at: ctx.now });
  }
  return plan;
}

/** One validated plan: a physical receipt at the assigned hub, then a separate FO/IFO checkout batch. */
export function planFoSend(targets: Item[], input: SendInput, ctx: HandoverContext,
  confirmed: Set<string>, sentBy: ReadonlyMap<string,Sender>): HandoverPlan {
  const pending = targets.filter(t => t.item_type === 'rig' && t.status === 'pending');
  if (!pending.length || !['im','admin'].includes(ctx.loginRole ?? '') ||
      !['im','admin'].includes(ctx.senderRole ?? '') || input.internalName?.trim() ||
      !ctx.people.some(p => p.person_id === input.recipient && (p.role === 'fo' || p.role === 'ifo'))) return planSend(targets,input,ctx);
  const missing = pending.filter(t => !READY_FOR_FIELD.has(ctx.qcStatus?.get(t.item_id) ?? '') || !confirmed.has(t.item_id));
  if (missing.length) return {items:[],events:[],errors:[`Confirm physical receipt of QC-passed or RTD rigs before sending: ${missing.map(t => t.item_id).join(', ')}.`]};
  const receive = planReceive(pending,{hub:input.fromHub, note:'Received before field checkout', sentBy},ctx);
  if (receive.errors.length) return receive;
  const received = new Map(receive.items.map(t => [t.item_id,t]));
  const send = planSend(targets.map(t => received.get(t.item_id) ?? t),input,ctx);
  if (send.errors.length) return send;
  return {...send,events:[...receive.events,...send.events]};
}
