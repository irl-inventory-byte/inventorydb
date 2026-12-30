"use server";
import { after } from "next/server";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import { newId } from "@/lib/new-id";
import { planSend } from "@/lib/handover";
import { rigHomeHub } from "@/lib/rig-hub";
import { isOpen, rigList } from "@/lib/qc-tracker";
import { currentAllocations } from "@/lib/qc-cycle";
import { istTimestamp } from "@/lib/time";
import { archiveReceipt } from "@/lib/receipt-archive";
import { siteUrl } from "../../handover/actions";
import { matchesOrigin, routes, valid, type RequestData, type Handoff } from "./model";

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
    if (from === "im" && !matchesOrigin(sender.hub, d.hub, hubs
      .filter((h) => h.active !== "false")
      .map((h) => ({ id: h.hub_id, city: h.city || h.name })))) {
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
    const qcStatus = new Map(checks.map((c) => [c.item_id, c.qc_status]));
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
        loginRole: user.role,
        now,
        newId,
        by: user.email || "",
        qcStatus,
      },
    );
    if (plan.errors.length) return { error: plan.errors.join(" ") };
    const rows = plan.events.map((e) => ({
      id: e.event_id,
      ic: e.item_id.slice(3),
      cycle: d.cycle,
      name: sender.name,
      recipient: recipient.name,
      city: hubs.find((h) => h.hub_id === hub.hub_id)?.city || hub.name,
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
