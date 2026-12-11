"use server";

import { redirect } from "next/navigation";
import { requireDatabaseMoveOwner } from "@/lib/authz";
import { getSwitching } from "@/lib/store";
import { startJob, type MoveJob } from "@/lib/store/move";

async function start(kind: MoveJob["kind"]) {
  const user = await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  await sw.whenReady();
  if (kind === "switch" && sw.state === "postgres") redirect("/admin/database-move?error=done");
  if (!startJob(sw, kind, user.email ?? "unknown")) redirect("/admin/database-move?error=busy");
  redirect("/admin/database-move");
}

export async function copyNow() {
  await start("copy");
}

export async function checkNow() {
  await start("check");
}

export async function switchNow(formData: FormData) {
  if (String(formData.get("confirm") ?? "").trim().toUpperCase() !== "SWITCH") {
    redirect("/admin/database-move?error=confirm");
  }
  await start("switch");
}

/** Recount the movement totals and FO check-outs from every event, in the background (lib/store/event-totals.ts, fo-checkouts.ts). */
export async function rebuildTotals() {
  await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  void sw.postgres.totals.rebuild({ force: true }).catch(() => undefined);
  void sw.postgres.fo.rebuild({ force: true }).catch(() => undefined);
  redirect("/admin/database-move");
}

/** Work out every receipt again from the events, in the background (see lib/store/receipt-heads.ts). */
export async function rebuildReceipts() {
  await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  void sw.postgres.receiptHeads.rebuild({ force: true }).catch(() => undefined);
  redirect("/admin/database-move");
}

/** Work out every item's summaries (newest events, rig leaderboard) again, in the background (lib/store/item-summaries.ts). */
export async function rebuildSummaries() {
  await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  void sw.postgres.summaries.rebuild({ force: true }).catch(() => undefined);
  redirect("/admin/database-move");
}

/** Post the owed spans check Slack alert now (FoCheckouts.deliverSpansCheckAlert), e.g. after Slack was reconnected. */
export async function sendSpansAlertNow() {
  await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  const sent = await sw.postgres.fo.deliverSpansCheckAlert();
  redirect(`/admin/database-move?${sent ? "notice=alertSent" : "error=alertNotSent"}`);
}

/** Drop the owed spans check Slack alert made due at the given check (alert_at) unsent; a newer one stays owed. */
export async function dismissSpansAlert(formData: FormData) {
  await requireDatabaseMoveOwner();
  const sw = getSwitching();
  if (!sw) redirect("/admin/database-move?error=nodb");
  const alertAt = String(formData.get("alertAt") ?? "");
  let dismissed = false;
  try {
    dismissed = await sw.postgres.fo.dismissSpansCheckAlert(alertAt);
  } catch (err) {
    console.error("[database move] could not dismiss the spans check alert:", err);
    redirect("/admin/database-move?error=alertDismissFailed");
  }
  redirect(`/admin/database-move?${dismissed ? "notice=alertDismissed" : "error=alertGone"}`);
}
