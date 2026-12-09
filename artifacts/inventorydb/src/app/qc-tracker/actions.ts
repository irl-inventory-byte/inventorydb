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
  QC_TRACKER_IM_ROLES,
  QC_TRACKER_QC_ROLES,
  fromLocalInput,
  isLateBooking,
  isOpen,
  rigList,
} from "@/lib/qc-tracker";
import { archiveReceipt } from "@/lib/receipt-archive";
import type { QcBooking } from "@/lib/schema";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { run, siteUrl } from "../handover/actions";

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

/* ---------------- Ops (IC login): book, edit, cancel ---------------- */

async function bookingFields(fd: FormData, view: string) {
  const store = getStore();
  const [people, hubs] = await Promise.all([store.list("people"), store.list("hubs")]);
  const fo = people.find((p) => p.person_id === field(fd, "fo") && p.active !== "false" && (p.role === "fo" || p.role === "ifo"));
  if (!fo) back(view, { error: "Choose the FO. Not on the list? Add them in Manage people first." });
  const hub = hubs.find((h) => h.hub_id === field(fd, "hub") && h.active !== "false");
  if (!hub) back(view, { error: "Choose the location." });
  const report_at = fromLocalInput(field(fd, "report_at"));
  if (!report_at) back(view, { error: "Enter the FO reporting time." });
  const business_at = fromLocalInput(field(fd, "business_at"));
  const rigs = Number(field(fd, "rigs"));
  if (!Number.isInteger(rigs) || rigs < 1 || rigs > MAX_RIGS_PER_BOOKING) {
    back(view, { error: `Number of rigs must be 1 to ${MAX_RIGS_PER_BOOKING}.` });
  }
  const kit = KIT_PER_RIG.map((k) => {
    const v = field(fd, `kit_${k.key}`);
    if (!v) return "";
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > MAX_KIT_COUNT) back(view, { error: `${k.name} must be a whole number from 0 to ${MAX_KIT_COUNT}.` });
    return String(n);
  });
  return {
    kit: kit.join(";"),
    hub: hub!.hub_id,
    fo_id: fo!.person_id,
    fo_name: fo!.name,
    fo_phone: fo!.mobile ?? "",
    rigs: String(rigs),
    note: field(fd, "note").slice(0, 500),
    report_at,
    business_at,
  };
}

export async function createBooking(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const f = await bookingFields(fd, "ops");
  const all = await getStore().list("qc_tracker");
  if (all.some((b) => b.fo_id === f.fo_id && isOpen(b))) {
    back("ops", { error: `${f.fo_name} already has an open booking. Edit that one instead.` });
  }
  const now = istTimestamp();
  const empty = Object.fromEntries(
    ["rig_ids", "prep_at", "prep_by", "ready_at", "ready_by", "reported_at", "reported_by", "hand_at", "hand_by", "issued_at",
      "issued_by", "issue_batch", "exit_at", "exit_by", "leave_at", "leave_by", "cancel_at", "cancel_by", "cancel_reason",
      "edit_reason", "edit_at"].map((k) => [k, ""]),
  );
  const row = {
    ...empty,
    ...f,
    booking_id: newId("qb"),
    late_booking: isLateBooking(now, f.report_at) ? "yes" : "",
    created_at: now,
    created_by: (user.email ?? "").toLowerCase(),
    created_by_name: await whoIs(user),
    edit_count: "0",
    updated_at: now,
  } as QcBooking;
  await getStore().appendRows("qc_tracker", [row]);
  revalidatePath(PAGE);
  back("ops", { ok: `Booked ${f.rigs} rig${f.rigs === "1" ? "" : "s"} for ${f.fo_name}. QC can see it now.` });
}

export async function editBooking(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const { b } = await loadBooking("ops", field(fd, "id"));
  if (b.cancel_at || b.reported_at || b.leave_at) back("ops", { error: "This booking can't be edited any more: the FO has reported, or it was closed." });
  const reason = field(fd, "reason").slice(0, 300);
  if (!reason) back("ops", { error: "Give a reason for the edit." });
  const f = await bookingFields(fd, "ops");
  // Fewer rigs than QC already set aside: QC has to prepare again.
  const rigsChanged = Number(f.rigs) !== rigList(b).length && !!b.rig_ids;
  await save({
    ...b,
    ...f,
    ...(rigsChanged ? { rig_ids: "", prep_at: "", prep_by: "", ready_at: "", ready_by: "" } : {}),
    edit_count: String((Number(b.edit_count) || 0) + 1),
    edit_reason: `${reason} (${await whoIs(user)})`,
    edit_at: istTimestamp(),
  });
  back("ops", { ok: `Booking for ${f.fo_name} updated.${rigsChanged ? " The number of rigs changed, so QC must prepare it again." : ""}` });
}

export async function cancelBooking(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_BOOK_ROLES);
  const { b } = await loadBooking("ops", field(fd, "id"));
  if (!isOpen(b) || b.reported_at) back("ops", { error: "This booking can't be cancelled: the FO has reported, or it was already closed." });
  const reason = field(fd, "reason").slice(0, 300);
  if (!reason) back("ops", { error: "Give a reason for cancelling." });
  await save({ ...b, cancel_at: istTimestamp(), cancel_by: await whoIs(user), cancel_reason: reason });
  back("ops", { ok: `Booking for ${b.fo_name} cancelled.` });
}

/* ---------------- QC: rig IDs, ready, pull back ---------------- */

export async function prepareBooking(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_QC_ROLES);
  const markReady = field(fd, "ready") === "1";
  const { b, all } = await loadBooking("qc", field(fd, "id"));
  if (!isOpen(b) || b.reported_at) back("qc", { error: "This booking is closed or the FO has already reported." });

  const typed = fd.getAll("rig").map((v) => String(v).trim()).filter(Boolean);
  const need = Number(b.rigs) || 0;
  if (!typed.length) back("qc", { error: `Enter the rig IDs for ${b.fo_name}.` });
  if (markReady && typed.length !== need) back("qc", { error: `${b.fo_name} needs ${need} rig${need === 1 ? "" : "s"}. Enter all of them before marking ready.` });
  if (typed.length > need) back("qc", { error: `Only ${need} rig${need === 1 ? "" : "s"} booked.` });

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
    if (latestQc.get(id)?.status !== "pass") { problems.push(`${id}: latest QC result is not Pass`); continue; }
    if (!["in_stock", "with_qc", "pending", "pending_qc"].includes(item.status)) { problems.push(`${id}: not in stock (${item.status.replace(/_/g, " ")})`); continue; }
    ids.push(id);
  }
  if (problems.length) back("qc", { error: `Not saved. ${problems.join("; ")}.` });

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
  back("qc", { ok: markReady ? `${b.fo_name}'s rigs are ready. The IM can see them.` : `Rig IDs saved for ${b.fo_name}.` });
}

export async function pullBack(fd: FormData) {
  await requireRole(...QC_TRACKER_QC_ROLES);
  const { b } = await loadBooking("qc", field(fd, "id"));
  if (b.issued_at || b.hand_at) back("qc", { error: "The handover has started, so the rigs can't be pulled back here." });
  await save({ ...b, rig_ids: "", prep_at: "", prep_by: "", ready_at: "", ready_by: "" });
  back("qc", { ok: `Rigs pulled back from ${b.fo_name}'s booking. Prepare it again.` });
}

/* ---------------- IM: reported, handover, issued, clear out, leave ---------------- */

export async function imStep(fd: FormData) {
  const user = await requireRole(...QC_TRACKER_IM_ROLES);
  const step = field(fd, "step");
  const { b } = await loadBooking("im", field(fd, "id"));
  if (b.cancel_at) back("im", { error: "This booking was cancelled." });
  const now = istTimestamp();
  const name = await whoIs(user);

  if (step === "reported") {
    if (b.reported_at || b.leave_at) back("im", { error: "Already recorded." });
    await save({ ...b, reported_at: now, reported_by: name });
    back("im", { ok: `${b.fo_name} reported at ${now.slice(11, 16)}.` });
  }
  if (step === "leave") {
    if (b.issued_at || b.hand_at) back("im", { error: "The handover has started; FO on leave can't be recorded now." });
    await save({ ...b, leave_at: now, leave_by: name });
    back("im", { ok: `${b.fo_name} marked on leave.` });
  }
  if (step === "handover") {
    if (!b.reported_at) back("im", { error: "Record FO reported first." });
    if (!b.ready_at) back("im", { error: "QC has not marked the rigs ready yet." });
    if (b.hand_at) back("im", { error: "Already recorded." });
    await save({ ...b, hand_at: now, hand_by: name });
    back("im", { ok: `Handover started for ${b.fo_name}.` });
  }
  if (step === "exit") {
    if (!b.issued_at) back("im", { error: "Assets were not issued yet." });
    if (b.exit_at) back("im", { error: "Already recorded." });
    await save({ ...b, exit_at: now, exit_by: name });
    back("im", { ok: `${b.fo_name} cleared out. Receive the returned rigs on Receive items as usual.` });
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
  if (!b.hand_at) back("im", { error: "Start the handover first." });
  if (b.issued_at) back("im", { error: "Already issued." });
  const rigs = rigList(b);
  if (!rigs.length) back("im", { error: "QC has not set rigs aside for this booking." });

  const form = new FormData();
  form.set("scanned", rigs.join("\n"));
  form.set("recipient", b.fo_id);
  form.set("by", field(fd, "by"));
  const name = await whoIs(user);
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
          note: `QC checker tracker: issued to ${b.fo_name}.`,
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
