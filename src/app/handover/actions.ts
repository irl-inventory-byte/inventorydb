"use server";

import { newId } from "@/lib/new-id";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { actorOptions, allowedActors, defaultActor, displayName, resolveActor } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { adminOnlyError } from "@/lib/admin-only-items";
import {
  planHardwareOutcome,
  planReceive,
  planReceiveHeld,
  AWAITING_RECEIVE,
  type Sender,
  planSend,
  planFoSend,
  receivesHeld,
  type HandoverContext,
  type HandoverPlan,
} from "@/lib/handover";
import type { Item, Role, TabRows } from "@/lib/schema";
import { collectIds } from "@/lib/scan";
import { archiveReceipt } from "@/lib/receipt-archive";
import { HANDLER_ROLES, RECEIVE_ROLES, SEND_ROLES, handoverStoreFor } from "@/lib/access";
import { getStore } from "@/lib/store";
import { peopleActingAs } from "@/lib/roles";
import { istTimestamp, formatIst } from "@/lib/time";
import { allocationVersion, currentAllocations, canIssue, expired, withBooking, handoverOwner, handoverConflict } from "@/lib/qc-cycle";
import { invalidReservation, mergeReplacement, pendingSwaps, replacementSend, returnedSlots } from "@/lib/qc-swaps";
import { latestQcMap } from "@/lib/rig-state";
import { canCorrectRecipient, recipientProfile, recipientVersion, validProfile } from "./send/recipient";
import { activeFieldPerson, duplicateVisit, matchesBookedOfficer, rigList, isOpen, QC_TRACKER_IM_ROLES } from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";
import { revalidatePath } from "next/cache";

/** For items waiting to be received: who sent each one (its latest send), so receipts read "Sender → Receiver". */
async function sendersOf(targets: Item[]): Promise<Map<string, Sender>> {
  const waiting = targets.filter((t) => AWAITING_RECEIVE.has(t.status) && t.last_event_id);
  const out = new Map<string, Sender>();
  if (!waiting.length) return out;
  const events = await getStore().events({ eventIds: waiting.map((t) => t.last_event_id) });
  for (const e of events) {
    if (e.action !== "check_out") continue;
    out.set(String(e.item_id), { id: String(e.from_id ?? ""), name: String(e.from_person ?? "") });
  }
  return out;
}

// The site's own address, used for the QR code link inside the archived PDF.
// Exported so other handover-style flows (e.g. /ic/transfer) can archive + email a receipt the same way.
// AUTH_URL (set to the published address in production, the preview address in development) comes first,
// so links in receipt emails always point at this app on Replit.
export async function siteUrl() {
  const fixed = process.env.AUTH_URL?.trim().replace(/\/+$/, "");
  if (fixed && /^https?:\/\//.test(fixed)) return fixed;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

const go = (path: string, params: Record<string, string>) => `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`;

// Shared by both flows (and by /ic/transfer): collect the scanned cards, plan, save all-or-nothing,
// redirect with the result.
export async function run(
  formData: FormData,
  path: string,
  build: (targets: Item[], ctx: HandoverContext) => HandoverPlan | Promise<HandoverPlan>,
  summary: (plan: HandoverPlan) => Record<string, string>,
  onSaved?: (plan: HandoverPlan) => void | Promise<void>,
  // Who may use this flow, and which people can be named as Sent by / Received by.
  access: { roles: Role[]; actorRoles: Role[] } = { roles: HANDLER_ROLES, actorRoles: ["im", "rig", "internal"] },
  beforeCommit?: (plan: HandoverPlan) => QcBooking | undefined,
) {
  const user = await requireRole(...access.roles);
  // Scoped: the rig team can't scan rigs, and nobody can scan a type they can't see.
  const store = handoverStoreFor(user.role);

  // A whole scanned line that is a known code stays one code, even with spaces in it (a mobile's Asset Tag,
  // e.g. "Android Phone - 0221"). Every other line is split into codes as before.
  const lines = String(formData.get("scanned") ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const wholeLines = await store.getItemsByIds(lines);
  const ids = [
    ...new Set([
      ...lines.filter((l) => wholeLines.has(l)),
      ...collectIds(lines.filter((l) => !wholeLines.has(l)).join("\n"), formData.getAll("ids").map(String)),
    ]),
  ];
  if (!ids.length) redirect(go(path, { error: "Scan or tick at least one item." }));

  const [found, hubs, sheetPeople, users] = await Promise.all([
    store.getItemsByIds(ids),
    store.list("hubs"),
    store.list("people"),
    store.list("users"),
  ]);

  // Primary / secondary role: the signed-in person acts in the role they switched to, and the person it is
  // sent to counts in the category it was chosen under (e.g. an IM who is also QC, chosen under "QC team").
  const people = peopleActingAs(sheetPeople, users, {
    actor: defaultActor(user),
    actorRole: user.role,
    recipient: String(formData.get("recipient") ?? ""),
    recipientRole: formData.get("qcBooking") ? undefined : String(formData.get("recipientRole") ?? ""),
  });

  // Who is recording the handover (Sent by / Received by). Only an admin may name someone else; anyone
  // else is always recorded as themselves, whatever the form says. The signed-in account is saved separately.
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const isAdmin = user.role === "admin";
  const actor = resolveActor(
    isAdmin ? String(formData.get("by") ?? "") || defaultActor(user) : defaultActor(user),
    allowedActors(user, actorOptions(people, users, (id) => hubName.get(id) ?? id, access.actorRoles)),
  );
  if (!actor) {
    redirect(
      go(path, {
        error: isAdmin
          ? "Choose an IM or admin for who is recording this handover."
          : "Your login is not linked to an active person in People. Ask an admin to link you on the Users screen.",
      }),
    );
  }

  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    const shown = missing.slice(0, 5).join(", ");
    redirect(go(path, { error: `Not found: ${shown}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}. Nothing was saved.` }));
  }

  // Two spellings of the same card (SD-1 and sd-1) count once, and the stored serial is what gets used.
  const targets = [...new Map(ids.map((id) => [found.get(id)!.item_id, found.get(id)!])).values()];
  const adminOnly = adminOnlyError(user.role, targets.map((t) => t.item_id));
  if (adminOnly) redirect(go(path, { error: adminOnly }));

  // The sender's role decides the rig rules (an admin's email has no person row). A QC or hardware login acts
  // as QC / hardware even if the person it is linked to has another role in People.
  const personRole = people.find((p) => p.person_id === actor)?.role;
  const senderRole: Role | "admin" =
    user.role === "qc" || user.role === "hardware" || user.role === "rsm" ? user.role : (personRole ?? "admin");

  const plan = await build(
    targets,
    {
      hubs,
      people,
      senderRole,
      loginRole: user.role,
      actorPersonId: actor,
      by: user.email ?? "unknown",
      now: istTimestamp(),
      newId,
    },
  );
  if (plan.errors.length) redirect(go(path, { error: `${plan.errors.join(" ")} Nothing was saved.` }));

  const issue = beforeCommit?.(plan);
  await store.commitBatch(plan.events, plan.items, issue);
  if (onSaved) await onSaved(plan);
  redirect(go(path, { done: String(plan.items.length), ...summary(plan) }));
}

export async function sendCards(formData: FormData) {
  return submitSend(formData);
}

export type ArrivalPrompt = { id:string; version:string; fo:string; rigs:string[]; scheduled:string };
class ArrivalRequired extends Error {
  constructor(readonly prompt: ArrivalPrompt) { super("Confirm FO arrival"); }
}

// Only the direct IM/Admin form can ask to record arrival alongside checkout.
// A confirmation must still pass the entire Send plan again under the same ticket lock.
export async function sendFromDesk(formData: FormData) {
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  if (user.viewOnly || formData.get("recipientRole") !== "fo" || formData.get("internalName") ||
      formData.get("hwOutcome") || formData.get("qcResult")) {
    redirect(go("/handover/send",{error:"Reopen Send and check the selected recipient."}));
  }
  try {
    await submitSend(formData, true);
  } catch (error) {
    if (error instanceof ArrivalRequired) return error.prompt;
    throw error;
  }
}

async function submitSend(formData: FormData, desk = false) {
  // Hardware team: R&D or Dead instead of sending a repaired rig to an IM.
  const hwOutcome = String(formData.get("hwOutcome") ?? "");
  if (hwOutcome === "rnd" || hwOutcome === "dead") return markHardwareOutcome(formData, hwOutcome);

  // QC team: Fail never sends the rig anywhere by itself — it just gets flagged QC fail and stays
  // exactly where it is (With QC team). Moving it to the hardware team is now a separate, deliberate
  // action (see handoverToHardware below), not something Fail does on its own.
  if (String(formData.get("qcResult") ?? "") === "fail") return recordQcFail(formData);

  const login = await requireRole(...SEND_ROLES);
  let id = String(formData.get("qcBooking") ?? "");
  const explicitTicket = !!id && !desk;
  const confirmation = desk ? String(formData.get("arrivalVersion") ?? "") : "";
  if (desk && (!!id !== !!confirmation || id.length > 128 || confirmation.length > 4096))
    redirect(go("/handover/send",{error:"The arrival confirmation is incomplete. Nothing was sent."}));
  // Never let a previous reservation replace the FO selected on direct Send.
  if (id || formData.get("recipientRole") === "fo" || formData.get("recipientRole") === "ifo") {
    const codes = new Set(collectIds(String(formData.get("scanned") ?? ""), formData.getAll("ids").map(String)).map(v => v.toUpperCase()));
    const stored = await getStore().list("qc_tracker");
    const live = currentAllocations(stored, await getStore().list("qc_checks"));
    if (live.some(b => pendingSwaps(b).some(r => codes.has(r.toUpperCase())) &&
        (!explicitTicket || !b.issued_at || b.booking_id !== id)))
      redirect(go("/qc-tracker",{view:"im",error:"This rig is reserved. Use Issue replacement on its original ticket."}));
    const matches = live.filter(b => isOpen(b) && !b.issue_batch && !expired(b) &&
      rigList(b).some(r => codes.has(r.toUpperCase())));
    const reserved = matches.find(b => handoverConflict(b, handoverOwner(login)));
    if (reserved && !(explicitTicket && login.role === "admin" && reserved.booking_id === id)) redirect(go("/handover/send", {error: handoverConflict(reserved, handoverOwner(login))}));
    const mismatch = !id && matches.find(b => b.fo_id !== formData.get("recipient"));
    if (mismatch && (login.role === "qc" || QC_TRACKER_IM_ROLES.includes(login.role))) {
      const rig = rigList(mismatch).find(r=>codes.has(r.toUpperCase()))!;
      redirect(go("/handover/send", {error: `${rig} is reserved for a different FO. Review the reservation before sending. Nothing was sent.`, move:rig}));
    }
    if (QC_TRACKER_IM_ROLES.includes(login.role)) {
      if (matches.length > 1 || (id && matches.some(b => b.booking_id !== id))) {
        redirect(go("/qc-tracker", {view:"im",error:"Send one booking at a time. Check the reserved rig IDs."}));
      }
      if (!id && matches.length) {
        id = matches[0].booking_id;
        formData.set("qcBooking",id);
      }
    }
  }
  if (id) {
    await requireRole(...QC_TRACKER_IM_ROLES);
    return withBooking(id, () => sendChecked(formData, hwOutcome, desk, confirmation, explicitTicket));
  }
  return sendChecked(formData, hwOutcome);
}

async function sendChecked(formData: FormData, hwOutcome: string, desk = false, confirmation = "", explicitTicket = false) {
  // Opened from the QC checkout tracker's "Assets handover" button: this send issues that booking's rigs.
  const qcBookingId = String(formData.get("qcBooking") ?? "");
  let qcBooking: QcBooking | undefined;
  let original: QcBooking | undefined;
  let correction: { previousFoId:string; previousOwner:string; previousUpdate:string } | undefined;
  let issuerId = "";
  let issuedBy = "";
  let arrival: ArrivalPrompt | undefined;
  if (qcBookingId) {
    const row = (await getStore().list("qc_tracker")).find(r => r.booking_id === qcBookingId);
    const checks = await getStore().list("qc_checks");
    qcBooking = row && currentAllocations([row], checks)[0];
    if (explicitTicket && qcBooking?.issued_at && pendingSwaps(qcBooking).length) {
      original = qcBooking;
      qcBooking = replacementSend(original);
      if (!original.handover_owner || !qcBooking || invalidReservation(returnedSlots(original),checks))
        redirect(go("/qc-tracker",{view:"im",error:"Recheck the replacement reservation with QC before issuing."}));
    }
    const why = !qcBooking ? "That QC checkout booking was not found." : qcBooking.cancel_at ? "That QC checkout booking was cancelled." : qcBooking.issued_at ? `The assets for ${qcBooking.fo_name} were already issued by ${qcBooking.issued_by || "someone else"}.` : "";
    if (why) redirect(go("/qc-tracker", { view: "im", error: why }));
    const sender = await requireRole(...QC_TRACKER_IM_ROLES);
    issuerId = sender.personId ?? "";
    issuedBy = sender.name || sender.email || "";
    const conflict = qcBooking && handoverConflict(qcBooking, handoverOwner(sender));
    if (conflict && (original || !(explicitTicket && sender.role === "admin"))) redirect(go("/qc-tracker", { view: "im", error: conflict }));
    if (confirmation && (!qcBooking || allocationVersion(qcBooking) !== confirmation))
      redirect(go("/handover/send",{error:"The ticket changed. Check the allocation and try again. Nothing was sent."}));
    if (desk && qcBooking && !qcBooking.reported_at && !sender.viewOnly && !qcBooking.handover_owner) {
      const candidate = {...qcBooking,reported_at:istTimestamp(),reported_by:issuedBy};
      if (canIssue(candidate)) {
        arrival = {id:qcBookingId, version:allocationVersion(qcBooking), fo:qcBooking.fo_name,
          rigs:rigList(qcBooking),scheduled:formatIst(qcBooking.report_at)};
        // In memory only. Never write a report on preview, cancellation or failed validation.
        qcBooking = candidate;
      }
    }
    if (!qcBooking || !canIssue(qcBooking)) redirect(go("/qc-tracker", { view: "im", error: "Check that the ticket is open, the FO has reported and all rigs are ready." }));
    if (explicitTicket) {
      const fail = (error:string):never => redirect(go("/qc-tracker",{view:"im",error:`${error} Nothing was sent.`}));
      if (sender.viewOnly || formData.get("ticketReview") !== allocationVersion(qcBooking))
        fail("Ticket changed or not confirmed. Reopen the handover and review the recipient.");
      const recipient = (await getStore().list("people")).find(p=>p.person_id===formData.get("recipient"));
      if (!recipient || !activeFieldPerson(recipient) || recipient.role !== formData.get("recipientRole"))
        return fail("The recipient no longer matches Manage people.");
      const profile = recipientProfile(recipient);
      if (!validProfile(profile) || formData.get("confirmedRecipient") !== recipientVersion(profile,String(formData.get("hub") || "")))
        fail("Confirm the current recipient name and email before sending.");
      if (!matchesBookedOfficer(qcBooking,recipient)) {
        if (original) fail("The replacement must go to the original FO.");
        if (!canCorrectRecipient(qcBooking,sender)) fail("Only the assigned IM or an admin can change the recipient.");
        const next = {...qcBooking, fo_id:profile.id, fo_name:profile.name, fo_phone:profile.phone};
        if (duplicateVisit(currentAllocations(await getStore().list("qc_tracker"),await getStore().list("qc_checks")),next,next.booking_id))
          fail("This recipient already has an open booking for this visit.");
        correction = {previousFoId:qcBooking.fo_id,previousOwner:qcBooking.handover_owner || "",previousUpdate:qcBooking.updated_at || ""};
        qcBooking = {...next,edit_at:istTimestamp(),edit_count:String((Number(next.edit_count)||0)+1),
          edit_reason:`Recipient corrected by ${sender.name || sender.email}: ${qcBooking.fo_name} (${qcBooking.fo_id}) → ${profile.name} (${profile.id})`};
      }
    }
    if (formData.get("recipient") !== qcBooking.fo_id || !["fo", "ifo"].includes(String(formData.get("recipientRole"))) || formData.get("internalName")) {
      redirect(go("/qc-tracker", {view:"im",error:"This handover is for a different FO. Reopen the correct ticket. Nothing was sent."}));
    }
  }

  // The person (or a typed "Internal" name) and the location are both required; planSend refuses the
  // send if either is missing.
  const subTeamRaw = String(formData.get("sub_team") ?? "");
  const input = {
    fromHub: String(formData.get("fromHub") ?? ""),
    recipient: String(formData.get("recipient") ?? ""),
    internalName: String(formData.get("internalName") ?? ""),
    toHub: String(formData.get("hub") ?? ""),
    note: String(formData.get("note") ?? ""),
    // Only meaningful when sending to the rig role: which of the two sub-teams this is actually going
    // to today (see SendToFields.tsx and lib/handover.ts's planSend).
    subTeam: subTeamRaw === "productivity" ? ("productivity" as const) : subTeamRaw === "rig" ? ("rig" as const) : undefined,
  };
  // QC team: the QC result chosen on the Send page, saved for every rig in the send.
  const qcResult = String(formData.get("qcResult") ?? "");
  const qcComment = String(formData.get("qcComment") ?? "").trim().slice(0, 1000);
  let qcRows: TabRows["qc_checks"][] = [];
  // Hardware team → IM (Repaired): was the rig sanitized? Yes / No, saved on the receipt and the rig's history.
  // Chosen per rig ({"IC-6":"yes","IC-7":"no"}); an older page sends one answer for all rigs.
  const sanitized = String(formData.get("sanitized") ?? "");
  const allText = sanitized === "yes" ? "Yes" : sanitized === "no" ? "No" : "";
  const sanitizedMap = new Map<string, string>();
  try {
    const raw: unknown = JSON.parse(String(formData.get("sanitizedMap") ?? "") || "{}");
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) if (v === "yes" || v === "no") sanitizedMap.set(k.trim().toUpperCase(), v === "yes" ? "Yes" : "No");
    }
  } catch {
    // ignore a broken value; the check below asks for the answers again
  }
  const sanitizedOf = (id: string) => sanitizedMap.get(id.trim().toUpperCase()) ?? allText;
  let hwRows: TabRows["hardware_updates"][] = [];

  await run(
    formData,
    qcBookingId && !arrival ? `/handover/send?${new URLSearchParams({qcBooking:qcBookingId})}` : "/handover/send",
    async (targets, ctx) => {
      // Use the actual recipient too, not just the category submitted by the form.
      if (!qcBooking && ctx.people.some(p => p.person_id === input.recipient && activeFieldPerson(p) && p.role !== formData.get("recipientRole"))) {
        const rigs = new Set(targets.filter(t => t.item_type === "rig").map(t => t.item_id.toUpperCase()));
        if (rigs.size && currentAllocations(await getStore().list("qc_tracker"), await getStore().list("qc_checks")).some(b => b.handover_owner && isOpen(b) && !expired(b) && rigList(b).some(r => rigs.has(r.toUpperCase())))) {
          return { events: [], items: [], errors: ["Resume this reserved handover in the checkout tracker."] };
        }
      }
      if (qcBooking) {
        issuedBy = displayName(ctx.people, issuerId) || issuedBy;
        // Match exactly on rigs. Other kit items can still travel in the same batch.
        const sent = new Set(targets.filter(t => t.item_type === "rig").map(t => t.item_id.toUpperCase()));
        const assigned = new Set(rigList(qcBooking).map(r => r.toUpperCase()));
        const left = [...assigned].filter(r => !sent.has(r));
        const extra = targets.filter(t => t.item_type === "rig" && !assigned.has(t.item_id.toUpperCase()));
        const reviewed = ctx.people.find(p => p.person_id === input.recipient);
        const errors = [
          ...(original && targets.some(t => t.item_type !== "rig" || t.current_hub !== original!.hub)
            ? ["Send only the replacement rigs from the assigned hub."] : []),
          ...(explicitTicket && (!reviewed || formData.get("confirmedRecipient") !== recipientVersion(recipientProfile(reviewed),input.toHub))
            ? ["Recipient details changed. Review the ticket again."] : []),
          ...(!ctx.people.some(p => p.role === formData.get("recipientRole") && matchesBookedOfficer(qcBooking, p)) ? ["The booked FO no longer matches Manage people. Check the ticket before sending."] : []),
          ...(left.length ? [`Include every rig set aside for ${qcBooking.fo_name}: ${left.join(", ")}.`] : []),
          ...(extra.length ? [`Not allocated to this ticket: ${extra.map(t => t.item_id).join(", ")}. Ask QC to update the allocation first.`] : []),
        ];
        if (errors.length) return { events: [], items: [], errors };
      }
      // Use the same QC result as the tracker and the scanner.
      const qcStatus = new Map<string, string>();
      if (targets.some((t) => t.item_type === "rig")) {
        for (const [id,status] of latestQcMap(await getStore().list("qc_checks"))) qcStatus.set(id,status);
      }

      if (ctx.senderRole === "qc" && qcResult === "transfer") {
        // QC → QC transfer: no result is saved; the other QC person receives the rig and checks it.
        const to = ctx.people.find((p) => p.person_id === input.recipient);
        if (!to || to.role !== "qc") {
          return { events: [], items: [], errors: ["A transfer goes to another QC person. Choose one from the QC team."] };
        }
        if (to.person_id === ctx.actorPersonId) {
          return { events: [], items: [], errors: ["Choose another QC person, not yourself."] };
        }
      } else if (ctx.senderRole === "qc") {
        if (qcResult !== "pass") {
          return { events: [], items: [], errors: ["Choose Pass to send this rig to an IM, or Transfer to send it to another QC person."] };
        }
        if (ctx.people.find((p) => p.person_id === input.recipient)?.role === "qc") {
          return { events: [], items: [], errors: ["To send to another QC person, choose Transfer."] };
        }
        // Pass applies to every rig in this send, and goes to an IM.
        for (const t of targets) qcStatus.set(t.item_id, qcResult);
        qcRows = targets.map((t) => ({
          check_id: ctx.newId("qc"),
          item_id: t.item_id,
          recorded_at: ctx.now,
          recorded_by: ctx.by,
          recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
          qc_status: qcResult,
          comment: qcComment,
        }));
      } else {
        // Hardware team: "Repaired" goes to an IM, "Send to hardware" to ANOTHER hardware person.
        if (ctx.senderRole === "hardware") {
          const to = ctx.people.find((p) => p.person_id === input.recipient);
          if (hwOutcome === "transfer") {
            if (!to || to.role !== "hardware") {
              return { events: [], items: [], errors: ["\"Send to hardware\" goes to another hardware person. Choose one from the Hardware team."] };
            }
            if (to.person_id === ctx.actorPersonId) {
              return { events: [], items: [], errors: ["Choose another hardware person, not yourself."] };
            }
          } else if (hwOutcome === "repaired" && to && to.role !== "im") {
            return { events: [], items: [], errors: ["A repaired rig goes to an IM. To hand it to another hardware person, choose \"Send to hardware\"."] };
          } else if (hwOutcome === "repaired" && targets.some((t) => t.item_type === "rig" && !sanitizedOf(t.item_id))) {
            const left = targets.filter((t) => t.item_type === "rig" && !sanitizedOf(t.item_id)).map((t) => t.item_id);
            return { events: [], items: [], errors: [`Choose the Sanitization status (Yes or No) for: ${left.join(", ")}.`] };
          } else if (!hwOutcome) {
            return { events: [], items: [], errors: ["Choose the rig status."] };
          }
        }
        // IM → QC team: the rig's QC goes back to "QC pending" until QC records Pass or Fail.
        // Hardware team → IM: the rig is "Repaired · Ready for field".
        const toRole = String(ctx.people.find((p) => p.person_id === input.recipient)?.role ?? "").toLowerCase() || undefined;
        // Rigs that were with the hardware team count as repaired when they go to an IM, whoever sends them.
        const rigs = targets.filter((t) => t.item_type === "rig");
        const fromHardware =
          ctx.senderRole === "hardware" || (rigs.length > 0 && rigs.every((t) => t.status === "with_hardware"));
        const mark =
          toRole === "qc" && !fromHardware
            ? { status: "qc_pending" as const, comment: "Sent to QC for checking" }
            : fromHardware && toRole === "im"
              ? { status: "repaired" as const, comment: "Repaired by hardware team · QC passed" }
              : undefined;
        if (ctx.senderRole === "hardware" && toRole === "im") {
          // On the receipt (the send note) and in each rig's hardware updates.
          const rigsSent = targets.filter((t) => t.item_type === "rig" && sanitizedOf(t.item_id));
          const answers = new Set(rigsSent.map((t) => sanitizedOf(t.item_id)));
          const summary =
            answers.size === 1
              ? `Sanitization: ${[...answers][0]}`
              : `Sanitization: ${rigsSent.map((t) => `${t.item_id} ${sanitizedOf(t.item_id)}`).join(", ")}`;
          if (rigsSent.length) input.note = [summary, input.note.trim()].filter(Boolean).join(" · ");
          hwRows = rigsSent
            .map((t) => ({
              update_id: ctx.newId("hw"),
              item_id: t.item_id,
              recorded_at: ctx.now,
              recorded_by: ctx.by,
              recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
              update_type: "Sanitization",
              comment: sanitizedOf(t.item_id),
            }));
        }
        // IM → FO / IFO / internal with a rig the hardware team repaired: it goes out as "QC passed".
        if (!mark && ctx.senderRole !== "hardware" && (toRole === "fo" || toRole === "ifo" || toRole === "internal" || (!toRole && input.internalName.trim()))) {
          qcRows = targets
            .filter((t) => t.item_type === "rig" && qcStatus.get(t.item_id) === "repaired")
            .map((t) => ({
              check_id: ctx.newId("qc"),
              item_id: t.item_id,
              recorded_at: ctx.now,
              recorded_by: ctx.by,
              recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
              qc_status: "pass" as const,
              comment: "Repaired by hardware · QC passed when sent to the field",
            }));
        }
        if (mark) {
          qcRows = targets
            .filter((t) => t.item_type === "rig")
            .map((t) => ({
              check_id: ctx.newId("qc"),
              item_id: t.item_id,
              recorded_at: ctx.now,
              recorded_by: ctx.by,
              recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
              qc_status: mark.status,
              comment:
                mark.status === "repaired" && sanitizedOf(t.item_id)
                  ? `${mark.comment} · Sanitization: ${sanitizedOf(t.item_id)}`
                  : mark.comment,
            }));
        }
      }

      const confirmed = new Set(formData.getAll("confirmReceipt").map(String));
      const plan = planFoSend(targets, input, { ...ctx, qcStatus }, confirmed,
        confirmed.size ? await sendersOf(targets) : new Map());
      if (plan.errors.length) return plan;

      // Use the planned custody, not the submitted role. Pending rigs can also
      // have a separate receive batch here; only the FO receipt gets this note.
      const checkout = plan.events.filter(e => e.action === "check_out" && e.status_after === "with_fo");
      if (checkout.length) {
        const answers = formData.getAll("maskAndHeadcap");
        if (answers.length !== 1 || (answers[0] !== "yes" && answers[0] !== "no")) {
          return { events: [], items: [], errors: ["Choose Yes or No for Face Mask and Headcap before FO checkout."] };
        }
        if (answers[0] === "yes") {
          for (const event of checkout) {
            event.note = ["Face Mask and Headcap issued to the FO.", event.note].filter(Boolean).join(" ");
          }
        }
      }
      return plan;
    },
    (plan): Record<string, string> => ({
      status: plan.items[0]?.status ?? "",
      person: plan.items[0]?.current_holder ?? "",
      hub: plan.items[0]?.current_hub ?? "",
      batch: plan.events.find(e => e.action === "check_out")?.batch_id ?? "",
    }),
    async (plan) => {
      // Custody and issue have committed together. These side effects are independent.
      const batchId = plan.events.find(e => e.action === "check_out")?.batch_id;
      const warnings: string[] = [];
      try {
        await Promise.all([
          qcRows.length ? getStore().appendRows("qc_checks", qcRows) : undefined,
          hwRows.length ? getStore().appendRows("hardware_updates", hwRows) : undefined,
        ]);
      } catch (error) {
        if (!qcBooking) throw error;
        console.error("Issued checkout history update failed", batchId, error);
        warnings.push("Rig history could not be updated.");
      }

      // Archive after redirect, independently of the history update.
      if (batchId) {
        try {
          const base = await siteUrl();
          const qcFo = qcBooking?.fo_id;
          after(() => archiveReceipt(batchId, base, qcFo ? { qcFo } : undefined));
        } catch (error) {
          if (!qcBooking) throw error;
          console.error("Issued checkout receipt setup failed", batchId, error);
          warnings.push("The receipt could not be scheduled.");
        }
      }
      if (qcBooking) {
        revalidatePath("/qc-tracker");
        const ok = [`Assets issued to ${qcBooking.fo_name}.`, ...warnings].join(" ");
        redirect(go("/qc-tracker", { view: "im", ok, ticket: qcBooking.booking_id }));
      }
    },
    { roles: SEND_ROLES, actorRoles: ["im", "rig", "qc", "hardware", "internal", "rsm"] },
    (plan) => {
      if (!qcBooking) return;
      // Validation can span midnight. Once the commit starts, expiry waits for the booking lock.
      if (expired(qcBooking)) redirect(go("/qc-tracker", {
        view: "im", error: "This ticket expired at midnight IST. Nothing was sent.",
      }));
      if (arrival && !confirmation) throw new ArrivalRequired(arrival);
      const now = istTimestamp();
      if (original) return mergeReplacement(original,plan.events.find(e => e.action === "check_out")?.batch_id ?? "",now,issuedBy);
      return {
        ...qcBooking,
        ...correction,
        ...(arrival && {reported_at:now,reported_by:issuedBy}),
        handover_owner: "", handover_name: "",
        hand_at: qcBooking.hand_at || now, hand_by: qcBooking.hand_by || issuedBy,
        issued_at: now, issued_by: issuedBy,
        issue_batch: plan.events.find(e => e.action === "check_out")?.batch_id ?? "",
        updated_at: now,
      };
    },
  );
}

/** Hardware team marks the rigs they hold as R&D or Dead (from the Send page). No receipt: nothing changes hands. */
async function markHardwareOutcome(formData: FormData, outcome: "rnd" | "dead") {
  const reason = String(formData.get("hwReason") ?? "").trim().slice(0, 1000);
  let updates: TabRows["hardware_updates"][] = [];
  await run(
    formData,
    "/handover/send",
    (targets, ctx) => {
      const plan = planHardwareOutcome(targets, { outcome, reason }, ctx);
      updates = plan.items.map((t) => ({
        update_id: ctx.newId("hw"),
        item_id: t.item_id,
        recorded_at: ctx.now,
        recorded_by: ctx.by,
        recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
        update_type: outcome === "dead" ? "Declared dead" : "Moved to R&D",
        comment: reason,
      }));
      return plan;
    },
    (): Record<string, string> => ({ outcome }),
    async () => {
      if (updates.length) await getStore().appendRows("hardware_updates", updates);
    },
    { roles: SEND_ROLES, actorRoles: ["im", "rig", "qc", "hardware", "internal", "rsm"] },
  );
}

/**
 * QC team: record a Fail. This is now the ONLY thing choosing "Fail" does — the rig stays exactly
 * where it is (With QC team / "with_qc"), nothing changes hands, and no handover event is created.
 * It simply gets flagged "QC fail" (via the qc_checks row), which is what puts it on the dashboard's
 * "QC fail" tile and the "Fail" filter on Rig checks. Handing it to the hardware team afterwards is a
 * separate, deliberate step — see handoverToHardware below.
 */
export async function recordQcFail(formData: FormData) {
  const qcComment = String(formData.get("qcComment") ?? "").trim().slice(0, 1000);
  if (!qcComment) redirect(go("/handover/send", { error: "Write what failed." }));
  let qcRows: TabRows["qc_checks"][] = [];
  await run(
    formData,
    "/handover/send",
    (targets, ctx) => {
      if (ctx.senderRole !== "qc") {
        return { events: [], items: [], errors: ["Only the QC team can record a Fail."] };
      }
      const notHeld = targets.filter(
        (t) => t.item_type !== "rig" || t.status !== "with_qc" || t.current_holder !== ctx.actorPersonId,
      );
      if (notHeld.length) {
        return {
          events: [],
          items: [],
          errors: [
            `You can only fail rigs that are with you right now (receive them first on Receive items): ${notHeld
              .map((t) => t.item_id)
              .join(", ")}.`,
          ],
        };
      }
      qcRows = targets.map((t) => ({
        check_id: ctx.newId("qc"),
        item_id: t.item_id,
        recorded_at: ctx.now,
        recorded_by: ctx.by,
        recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
        qc_status: "fail" as const,
        comment: qcComment,
      }));
      // No handover: status, holder and hub are all unchanged — only updated_at moves, so a failed
      // rig doesn't look stale on a list sorted by that.
      return { events: [], items: targets.map((t) => ({ ...t, updated_at: ctx.now })), errors: [] };
    },
    (): Record<string, string> => ({ status: "qc_fail" }),
    async () => {
      if (qcRows.length) await getStore().appendRows("qc_checks", qcRows);
    },
    { roles: SEND_ROLES, actorRoles: ["im", "rig", "qc", "hardware", "internal", "rsm"] },
  );
}

/**
 * QC team: hand a QC-failed rig over to the hardware team. This is now the ONLY action that actually
 * moves a failed rig to hardware — recording Fail (above) never does it on its own. Reached from its
 * own page (/qc/handover), linked from the "QC fail" tile and from Rig checks.
 */
export async function handoverToHardware(formData: FormData) {
  await run(
    formData,
    "/qc/handover",
    async (targets, ctx) => {
      if (ctx.senderRole !== "qc") {
        return { events: [], items: [], errors: ["Only the QC team can hand a rig over to hardware."] };
      }
      const qcStatus = new Map<string, string>();
      for (const c of await getStore().list("qc_checks")) qcStatus.set(c.item_id, c.qc_status);
      const notFailed = targets.filter((t) => t.item_type !== "rig" || qcStatus.get(t.item_id) !== "fail");
      if (notFailed.length) {
        return {
          events: [],
          items: [],
          errors: [`Only QC-failed rigs can be handed over to hardware: ${notFailed.map((t) => t.item_id).join(", ")}.`],
        };
      }
      const input = {
        fromHub: "",
        recipient: String(formData.get("recipient") ?? ""),
        toHub: "",
        note: String(formData.get("note") ?? ""),
      };
      return planSend(targets, input, { ...ctx, qcStatus });
    },
    (plan): Record<string, string> => ({ person: plan.items[0]?.current_holder ?? "" }),
    async (plan) => {
      const batchId = plan.events[0]?.batch_id;
      if (!batchId) return;
      const base = await siteUrl();
      after(() => archiveReceipt(batchId, base));
    },
    { roles: SEND_ROLES, actorRoles: ["im", "rig", "qc", "hardware", "internal", "rsm"] },
  );
}

/** A hub in Bangalore (its city or name says Bangalore / Bengaluru). */
const isBangalore = (h: { city?: string; name?: string } | undefined) =>
  /bangalore|bengaluru/i.test(`${h?.city ?? ""} ${h?.name ?? ""}`);

export async function receiveCards(formData: FormData) {
  const hub = String(formData.get("hub") ?? "");
  const note = String(formData.get("note") ?? "");
  const expectedRaw = String(formData.get("expected") ?? "").trim();
  const expected = expectedRaw === "" ? undefined : Number(expectedRaw);
  if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
    redirect(go("/handover/receive", { error: "Expected count must be a whole number." }));
  }
  // Rigs coming back from an FO (out in the field):
  //   received at a Bangalore hub  → QC pending: it must go to the QC team before it goes out again;
  //   received in any other city   → QC passed: it can go back to the field straight away.
  let qcRows: TabRows["qc_checks"][] = [];
  await run(
    formData,
    "/handover/receive",
    // QC / hardware team: receive the rigs sent to them. Everyone else: take items into stock at a hub.
    async (targets, ctx) => {
      const sentBy = await sendersOf(targets);
      if (receivesHeld(ctx.senderRole)) return planReceiveHeld(targets, { note, sentBy }, ctx);
      const plan = planReceive(targets, { hub, note, expected, sentBy }, ctx);
      if (!plan.errors.length) {
        const where = ctx.hubs.find((h) => h.hub_id === hub);
        const inBangalore = isBangalore(where);
        qcRows = targets
          .filter((t) => t.item_type === "rig" && t.status === "with_fo")
          .map((t) => ({
            check_id: ctx.newId("qc"),
            item_id: t.item_id,
            recorded_at: ctx.now,
            recorded_by: ctx.by,
            recorded_by_name: displayName(ctx.people, ctx.actorPersonId),
            qc_status: inBangalore ? ("qc_pending" as const) : ("pass" as const),
            comment: inBangalore
              ? "Back from the field (FO) in Bangalore · send to the QC team before the next use"
              : `Back from the field (FO) in ${(where?.city || where?.name || "").trim() || "another city"} · QC passed`,
          }));
      }
      return plan;
    },
    (plan): Record<string, string> => ({
      ...(plan.mismatch ? { mismatch: plan.mismatch } : {}),
      // So the page can show what was just received, from whom.
      ...(plan.events[0]?.batch_id ? { batch: plan.events[0].batch_id } : {}),
    }),
    async (plan) => {
      if (qcRows.length) await getStore().appendRows("qc_checks", qcRows);

      // Items taken back from an FO or IFO: save the receipt (PDF, Receipts tab) and email it to them and
      // to the person who received, like a send receipt. Runs after the page has redirected.
      const batchId = plan.events[0]?.batch_id;
      if (!batchId) return;
      const people = await getStore().list("people");
      const roleOf = new Map(people.map((p) => [p.person_id, String(p.role ?? "").toLowerCase()]));
      const fromField = plan.events.some((e) => ["fo", "ifo"].includes(roleOf.get(e.from_id) ?? ""));
      if (!fromField) return;
      const base = await siteUrl();
      after(() => archiveReceipt(batchId, base));
    },
    { roles: RECEIVE_ROLES, actorRoles: ["im", "rig", "qc", "hardware", "internal", "rsm"] },
  );
}