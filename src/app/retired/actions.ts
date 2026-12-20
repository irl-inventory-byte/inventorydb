"use server";

import { newId } from "@/lib/new-id";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { storeForAll } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { planCorrection } from "@/lib/correction";
import { collectIds } from "@/lib/scan";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { displayName } from "@/lib/actors";
import { saveReportFiles, linkReportFiles } from "@/lib/report-files";

/**
 * Retired items → "Scan to retire" (Admin and IM). Marks every scanned item as retired with the given
 * reason, as one "correct" event per item (the same event the Inventory Correct form and the Lost page
 * use). Repeats in one scan count once; items already retired are left alone.
 */
export async function retireScan(formData: FormData) {
  const user = await requireRole("admin", "im");
  const back = (q: Record<string, string>) => redirect(`/retired?${new URLSearchParams(q)}`);

  const note = String(formData.get("note") ?? "").trim().slice(0, 2000);
  if (note.length < 3) back({ error: "Add a reason (at least 3 characters) saying why." });

  const ids = collectIds(String(formData.get("scanned") ?? ""));
  if (!ids.length) back({ error: "Scan or enter at least one item." });

  const store = storeForAll(user.role);
  const found = await store.getItemsByIds(ids);
  const missing = ids.filter((id) => !found.has(id));
  const targets = [...new Map(ids.filter((id) => found.has(id)).map((id) => [found.get(id)!.item_id, found.get(id)!])).values()];
  const toRetire = targets.filter((t) => t.status !== "retired");

  if (!toRetire.length) {
    back({
      error: missing.length
        ? `Not found: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}. Nothing was saved.`
        : "Already retired. Nothing was saved.",
    });
  }

  const [hubs, people] = await Promise.all([store.list("hubs"), store.list("people")]);
  const plan = planCorrection(
    toRetire,
    { status: "retired", hub: "", holder: "", homeHub: "", note },
    { hubs, people, by: user.email ?? "unknown", now: istTimestamp(), newId },
  );
  if (plan.errors.length) back({ error: `${plan.errors.join(" ")} Nothing was saved.` });

  if (plan.items.length) {
    // Optional proof files (any photo format or PDF, kept as uploaded), linked to every retired item.
    const saved = await saveReportFiles(formData, user.email ?? "unknown");
    if (saved.error) back({ error: `${saved.error} Nothing was saved.` });
    await getStore().commitBatch(plan.events, plan.items);
    if (saved.files.length) {
      const byName = displayName(people, user.personId ?? "") || user.name || user.email || "";
      await linkReportFiles(plan.items.map((i) => i.item_id), saved.files, user.email ?? "unknown", byName);
      revalidatePath("/lost");
    }
    revalidatePath("/retired");
    revalidatePath("/dashboard");
    revalidatePath("/inventory");
  }

  back({
    retired: String(plan.items.length),
    ...(missing.length && { error: `Not found (skipped): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}.` }),
  });
}
