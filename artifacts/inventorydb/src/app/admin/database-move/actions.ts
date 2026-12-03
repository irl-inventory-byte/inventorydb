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
