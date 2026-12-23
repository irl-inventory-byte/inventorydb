import { displayName } from "./actors";
import type { HandoverContext, HandoverPlan } from "./handover";
import { isDemoRigId, varunOf } from "./rsm";
import type { Item, ItemEvent, Status } from "./schema";

/**
 * RSM phone scan (user, 2026-12-21): RSMs don't use Send / Receive. They scan a demo rig's QR to TAKE it (it is
 * theirs at once) and scan it again to RETURN it. Varun is the default sender (varunOf): every take is recorded
 * as from Varun, and every return goes back to Varun ("With internal", held by him).
 *
 *   Take:   a demo rig (ID "IC-D…") that is in stock, with the internal team, or sent to this RSM → "With RSM",
 *           held by the RSM at their hub. Never one with another RSM, an FO, QC, etc., or a QC-failed rig.
 *   Return: a rig with this RSM → back to Varun.
 */

/** Item statuses an RSM may take a demo rig from (pending_rsm only when it was sent to them). */
const TAKE_FROM: ReadonlySet<Status> = new Set(["in_stock", "with_internal", "pending_rsm"]);

export interface ScanCtx extends HandoverContext {
  /** The RSM's own hub (their People row), where a taken rig is recorded. */
  rsmHub: string;
}

const NO_VARUN = "Varun is not set up yet: ask an admin to tick him as Demo rig manager on the People page.";

const base = (ctx: HandoverContext, note: string) => ({
  batch_id: ctx.newId("b"),
  occurred_at: ctx.now,
  recorded_at: ctx.now,
  recorded_by: ctx.by,
  note,
});

const nameOrId = (ctx: HandoverContext, id: string) => displayName(ctx.people, id) || id;

/** Why this rig can't be taken, or "" when it can. */
export function takeError(item: Item, ctx: HandoverContext, latestQc?: string): string {
  if (item.item_type !== "rig" || !isDemoRigId(item.item_id)) return "Not a demo rig (only IC-D… rigs).";
  const me = ctx.actorPersonId;
  if (item.status === "with_rsm" && item.current_holder === me) return "Already with you.";
  if (item.status === "with_rsm" || (item.status === "pending_rsm" && item.current_holder !== me)) {
    return `With ${nameOrId(ctx, item.current_holder)}. They must return it first.`;
  }
  if (!TAKE_FROM.has(item.status)) return `Not available: it is ${item.status.replace(/_/g, " ")}. Ask Varun.`;
  if (latestQc === "fail") return "QC failed: this rig can't go out. Ask Varun.";
  return "";
}

export function planRsmTake(item: Item, ctx: ScanCtx, latestQc?: string): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  const why = takeError(item, ctx, latestQc);
  const varun = varunOf(ctx.people);
  if (why || !varun) {
    plan.errors.push(why || NO_VARUN);
    return plan;
  }
  const me = ctx.actorPersonId;
  const sentToMe = item.status === "pending_rsm";
  const hub = sentToMe ? item.current_hub : ctx.rsmHub || item.current_hub;
  const event: ItemEvent = {
    ...base(ctx, "Taken by scan (RSM)."),
    event_id: ctx.newId("e"),
    item_id: item.item_id,
    action: sentToMe ? "receive" : "check_out",
    from_id: varun.person_id,
    from_person: varun.name,
    to_id: me,
    to_person: nameOrId(ctx, me),
    from_hub: item.current_hub,
    hub,
    status_after: "with_rsm",
  };
  plan.events.push(event);
  plan.items.push({ ...item, status: "with_rsm", current_holder: me, current_hub: hub, sub_team: "", last_event_id: event.event_id, updated_at: ctx.now });
  return plan;
}

export function planRsmReturn(item: Item, ctx: HandoverContext): HandoverPlan {
  const plan: HandoverPlan = { events: [], items: [], errors: [] };
  const me = ctx.actorPersonId;
  if (item.item_type !== "rig" || !isDemoRigId(item.item_id)) {
    plan.errors.push("Not a demo rig (only IC-D… rigs).");
    return plan;
  }
  if (item.status !== "with_rsm" || item.current_holder !== me) {
    plan.errors.push(item.status === "with_rsm" ? `Not with you: it is with ${nameOrId(ctx, item.current_holder)}.` : "Not with you.");
    return plan;
  }
  const varun = varunOf(ctx.people);
  if (!varun) {
    plan.errors.push(NO_VARUN);
    return plan;
  }
  const activeHub = (id: string | undefined) => !!id && ctx.hubs.some((h) => h.hub_id === id && h.active !== "false");
  const hub = activeHub(varun.hub) ? varun.hub : item.current_hub;
  const event: ItemEvent = {
    ...base(ctx, "Returned by scan (RSM)."),
    event_id: ctx.newId("e"),
    item_id: item.item_id,
    action: "check_out",
    from_id: me,
    from_person: nameOrId(ctx, me),
    to_id: varun.person_id,
    to_person: varun.name,
    from_hub: item.current_hub,
    hub,
    status_after: "with_internal",
  };
  plan.events.push(event);
  plan.items.push({ ...item, status: "with_internal", current_holder: varun.person_id, current_hub: hub, sub_team: "", last_event_id: event.event_id, updated_at: ctx.now });
  return plan;
}

/** The rig ID in a scanned code: the code itself, or the last part of a link (…/inventory/IC-D1). */
export function scannedId(code: string): string {
  const t = code.trim();
  if (!/^https?:\/\//i.test(t)) return t;
  try {
    const parts = new URL(t).pathname.split("/").filter(Boolean);
    return decodeURIComponent(parts[parts.length - 1] ?? t);
  } catch {
    return t;
  }
}
