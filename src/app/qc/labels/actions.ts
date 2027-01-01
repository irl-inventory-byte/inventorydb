"use server";
import { after } from "next/server";
import { requireRole } from "@/lib/authz";
import { getStore, getSwitching } from "@/lib/store";
import { refuseIfViewOnly } from "@/lib/store/view-only";
import { newId } from "@/lib/new-id";
import { planSend } from "@/lib/handover";
import { rigHomeHub } from "@/lib/rig-hub";
import { isOpen, rigList } from "@/lib/qc-tracker";
import { currentAllocations } from "@/lib/qc-cycle";
import { istTimestamp } from "@/lib/time";
import { archiveReceipt } from "@/lib/receipt-archive";
import { siteUrl } from "../../handover/actions";
import { latestQcMap } from "@/lib/rig-state";
import { STATUS_LABELS } from "@/lib/labels";
import {
  canReviewLabel,
  matchesOrigin,
  routes,
  valid,
  validRigNumbers,
  type RequestData,
  type Handoff,
  type Cycle,
  type RigSticker,
} from "./model";

export async function setLabelValidity(
  id: string,
  value: boolean,
  previous: boolean | null,
): Promise<{ isValid: boolean } | { error: string }> {
  const user = await requireRole("admin", "im", "hardware", "qc");
  if (user.viewOnly)
    return { error: "View-only accounts cannot review labels." };
  await refuseIfViewOnly();
  if (
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
    typeof value !== "boolean" ||
    (previous !== null && typeof previous !== "boolean")
  )
    return { error: "Invalid label review." };

  const cycles = (Object.keys(routes) as Cycle[]).filter((c) =>
    canReviewLabel(user.role, c),
  );
  const pool = getSwitching()?.pool;
  if (!pool) return { error: "Label history is unavailable." };
  try {
    // Match the individual handoff, not the IC which may have many labels.
    const saved = await pool.query<{ isValid: boolean }>(
      `update qc_handoff_labels set is_valid = $2
       where id = $1 and cycle = any($3::text[])
         and is_valid is not distinct from $4::boolean
       returning is_valid as "isValid"`,
      [id, value, cycles, previous],
    );
    if (!saved.rows.length)
      return {
        error: "Label changed or unavailable. Refresh history before retrying.",
      };
    return saved.rows[0];
  } catch (error) {
    console.error({
      event: "qc_label_review_failed",
      kind: error instanceof Error ? error.name : "unknown",
    });
    return { error: "Could not save the label review. Please retry." };
  }
}

// The IC field and print-only dialog use the same inventory and QC snapshot.
// A rig can still have a status even if it isn't eligible for a label.
export async function lookupRigStatuses(
  numbers: string[],
): Promise<{ error: string } | { rigs: RigSticker[]; missing: string[] }> {
  const user = await requireRole("admin", "im", "hardware", "qc");
  if (user.viewOnly)
    return { error: "View-only accounts can reprint from history." };
  if (!validRigNumbers(numbers))
    return { error: "Enter 1–300 unique numeric IC numbers." };
  const ids = numbers.map((n) => `IC-${n}`);
  try {
    const store = getStore();
    const [items, checks, hubs] = await Promise.all([
      store.getItemsByIds(ids),
      store.list("qc_checks"),
      store.list("hubs"),
    ]);
    const latest = latestQcMap(checks);
    const locations = new Map(hubs.map((h) => [h.hub_id, h.city || h.name]));
    const rigs: RigSticker[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const rig = items.get(id);
      if (!rig || rig.item_type !== "rig" || rig.item_id !== id) {
        missing.push(id);
        continue;
      }
      const qc = latest.get(id);
      const result: Pick<RigSticker, "badge" | "colorCycle"> =
        qc === "repaired"
          ? { badge: "RTD RIG", colorCycle: "hw-qc" }
          : qc === "pass"
            ? { badge: "QC PASSED", colorCycle: "qc-im" }
            : qc === "fail"
              ? { badge: "QC FAIL", colorCycle: "qc-hw" }
              : { badge: "QC PENDING", colorCycle: "im-qc" };
      rigs.push({
        ic: id.slice(3),
        city: locations.get(rig.current_hub) || rig.current_hub || "—",
        state: rig.status,
        status: STATUS_LABELS[rig.status] || rig.status,
        ...result,
      });
    }
    return { rigs, missing };
  } catch (error) {
    console.error({
      event: "qc_rig_lookup_failed",
      kind: error instanceof Error ? error.name : "unknown",
    });
    return {
      error: "Could not load the current QC results. Please try again.",
    };
  }
}

export async function lookupRigStickers(
  numbers: string[],
): Promise<{ error: string } | { stickers: RigSticker[]; at: number }> {
  const result = await lookupRigStatuses(numbers);
  if ("error" in result) return result;
  const { rigs, missing } = result;
  if (missing.length)
    return {
      error: `Unknown rig: ${missing.slice(0, 5).join(", ")}. Check the IC numbers and try again.`,
    };
  const blocked = rigs.find((r) =>
    ["retired", "lost", "damaged", "rnd"].includes(r.state),
  );
  if (blocked)
    return {
      error: `IC-${blocked.ic} is ${blocked.status}. Check its status before printing a QC label.`,
    };
  return { stickers: rigs, at: Date.now() };
}

export async function dispatchLabels(
  d: RequestData,
): Promise<{ error: string } | { rows: Handoff[] }> {
  const user = await requireRole("admin", "im", "hardware", "qc");
  if (user.viewOnly || !valid(d))
    return { error: "Check your access, IC numbers and required fields." };
  const [from, to] = routes[d.cycle];
  if (
    user.role !== "admin" &&
    (user.role !== from || user.personId !== d.sender)
  )
    return { error: "Only the sending team can do this handoff." };
  const ids = d.ids.map((ic) => "IC-" + ic);
  try {
    const store = getStore();
    const [people, hubs, items, checks, bookings] = await Promise.all([
      store.list("people"),
      store.list("hubs"),
      store.getItemsByIds(ids),
      store.list("qc_checks"),
      store.list("qc_tracker"),
    ]);
    const sender = people.find(
      (p) =>
        p.person_id === d.sender && p.active !== "false" && p.role === from,
    );
    const recipient = people.find(
      (p) =>
        p.person_id === d.recipient && p.active !== "false" && p.role === to,
    );
    const checkout = d.checkout;
    if (checkout && !people.some(p =>
      p.person_id === checkout.personId && p.active !== "false" &&
      p.role === checkout.role.toLowerCase() && p.name.trim() === checkout.name
    )) {
      return { error: `The selected ${checkout.role} is no longer available. Refresh and select a name again.` };
    }
    const home = rigHomeHub(hubs);
    const hub =
      from === "im"
        ? hubs.find((h) => h.hub_id === d.hub && h.active !== "false")
        : home;
    if (!sender || !recipient || !hub || !home)
      return {
        error:
          "Choose active staff and a valid hub. QC requires a Bangalore hub.",
      };
    if (
      from === "im" &&
      !matchesOrigin(
        sender.hub,
        d.hub,
        hubs
          .filter((h) => h.active !== "false")
          .map((h) => ({ id: h.hub_id, city: h.city || h.name })),
      )
    ) {
      return { error: "Choose an IM assigned to the selected origin city." };
    }
    const targets = ids.flatMap((id) => {
      const item = items.get(id);
      return item?.item_type === "rig" && item.item_id === id ? [item] : [];
    });
    if (targets.length !== ids.length)
      return {
        error:
          "Unknown rig: " +
          ids
            .filter((id) => !targets.some((t) => t.item_id === id))
            .slice(0, 5)
            .join(", "),
      };
    const reserved = new Set(
      currentAllocations(bookings, checks).filter(isOpen).flatMap(rigList),
    );
    if (ids.some((id) => reserved.has(id)))
      return {
        error: `Reserved for checkout: ${ids
          .filter((id) => reserved.has(id))
          .slice(0, 5)
          .join(", ")}. Release the reservation first.`,
      };
    const now = istTimestamp();
    const qcStatus = latestQcMap(checks);
    const plan = planSend(
      targets,
      {
        recipient: d.recipient,
        fromHub: hub.hub_id,
        toHub: home.hub_id,
        note: d.remark.trim(),
      },
      {
        people,
        hubs,
        senderRole: from,
        actorPersonId: sender.person_id,
        qcTeamCheckout: d.cycle === "qc-im",
        loginRole: user.role,
        now,
        newId,
        by: user.email || "",
        qcStatus,
      },
    );
    if (plan.errors.length) return { error: plan.errors.join(" ") };
    // These fields describe the printed label, not a transfer to the officer.
    // The inventory event remains the authority for QC sender and IM custody.
    const labelLocation =
      checkout?.location.trim() ||
      hubs.find((h) => h.hub_id === hub.hub_id)?.city ||
      hub.name;
    const rows = plan.events.map((e) => ({
      id: e.event_id,
      ic: e.item_id.slice(3),
      cycle: d.cycle,
      name: checkout
        ? `${checkout.role} - ${checkout.name.trim()}`
        : sender.name,
      ...(checkout && { sentBy: e.from_person }),
      recipient: recipient.name,
      city: labelLocation,
      remark: d.remark.trim(),
      at: Date.parse(now),
      copies: d.copies,
    }));
    const pending =
      to === "qc"
        ? ids.map((item_id) => ({
            item_id,
            check_id: newId("qc"),
            recorded_at: now,
            recorded_by: user.email,
            recorded_by_name: sender.name,
            qc_status: "qc_pending",
            comment:
              from === "hardware"
                ? "Hardware return for QC recheck"
                : "Sent to QC for checking",
          }))
        : [];
    const base = await siteUrl();
    await store.commitLabelBatch(
      plan.events,
      plan.items,
      JSON.stringify(rows),
      JSON.stringify(pending),
      JSON.stringify(
        targets.map(
          ({
            item_id,
            status,
            current_hub,
            current_holder,
            last_event_id,
          }) => ({
            item_id,
            status,
            current_hub,
            current_holder,
            last_event_id,
          }),
        ),
      ),
    );
    after(() => archiveReceipt(plan.events[0].batch_id, base));
    console.info(
      JSON.stringify({
        event: "qc_label_handoff",
        count: rows.length,
        cycle: d.cycle,
      }),
    );
    return { rows };
  } catch (e) {
    console.error(
      JSON.stringify({
        event: "qc_label_handoff_error",
        kind: e instanceof Error ? e.name : "unknown",
      }),
    );
    return {
      error:
        "Could not confirm this handoff. Refresh and check history before retrying.",
    };
  }
}
