"use server";

import { requireRole } from "@/lib/authz";
import { handoverStoreFor } from "@/lib/access";
import { newId } from "@/lib/new-id";
import { planRsmReturn, planRsmTake, scannedId } from "@/lib/rsm-scan";
import { istTimestamp } from "@/lib/time";
import type { ScanOutcome } from "../CameraScanButton";

/**
 * One scanned QR from the RSM phone page: take the demo rig ("take") or return it ("return"). Saved at once;
 * the result is shown on the camera screen (lib/rsm-scan.ts has the rules).
 */
export async function rsmScan(mode: "take" | "return", code: string): Promise<ScanOutcome> {
  const user = await requireRole("rsm");
  const store = handoverStoreFor(user.role);
  const id = scannedId(code);
  const [found, people, hubs] = await Promise.all([store.getItemsByIds([id]), store.list("people"), store.list("hubs")]);
  const me = people.find((p) => p.person_id === user.personId && p.role === "rsm" && p.active !== "false");
  if (!me) return { ok: false, message: "Your login is not linked to an RSM person. Ask an admin." };
  const hit = found.get(id);
  if (!hit) return { id, ok: false, message: "Not found in the inventory." };
  // Read the item fresh, so a scan right after another one (or another RSM's scan) sees the latest state.
  const item = (await store.getItemFresh(hit.item_id)) ?? hit;
  const ctx = {
    hubs,
    people,
    actorPersonId: me.person_id,
    by: user.email ?? "unknown",
    now: istTimestamp(),
    newId,
    senderRole: "rsm" as const,
    loginRole: user.role,
    rsmHub: me.hub,
  };
  let plan;
  if (mode === "take") {
    const qc = (await store.list("qc_checks")).filter((c) => c.item_id === item.item_id).pop()?.qc_status;
    plan = planRsmTake(item, ctx, qc);
  } else {
    plan = planRsmReturn(item, ctx);
  }
  if (plan.errors.length) return { id: item.item_id, type: "Rig", ok: false, message: plan.errors.join(" ") };
  await store.commitBatch(plan.events, plan.items);
  const to = plan.events[0].to_person;
  return { id: item.item_id, type: "Rig", ok: true, message: mode === "take" ? "Now with you" : `Returned to ${to}` };
}
