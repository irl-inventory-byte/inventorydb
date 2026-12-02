"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { storeForAll } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { planCorrection } from "@/lib/correction";
import { collectIds } from "@/lib/scan";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";

/**
 * Report retired by scan: Admin and IM scan (or paste) one or more item codes and give a required
 * reason, from the /retired page's "Scan to retire" form (see ReportRetiredScan.tsx). Reuses the
 * same Correction machinery as the Lost/Broken pages' scan forms (reportLostScan in
 * src/app/lost/actions.ts) — a retirement is just a "correct" event that sets status to "retired".
 *
 * This action was missing entirely before: the form had no `action` wired up, so clicking "Retire"
 * just did a plain browser form submission that saved nothing — which is why retiring was silently
 * not working.
 */
export async function reportRetiredScan(formData: FormData) {
  const user = await requireRole("admin", "im");
  const back = (q: Record<string, string>) => redirect(`/retired?${new URLSearchParams(q)}`);

  const note = String(formData.get("note") ?? "").trim().slice(0, 2000);
  if (note.length < 3) back({ error: "Add a reason (at least 3 characters) saying why." });

  const ids = collectIds(String(formData.get("scanned") ?? ""));
  if (!ids.length) back({ error: "Scan or enter at least one item." });

  const store = storeForAll(user.role);
  const found = await store.getItemsByIds(ids);
  const missing = ids.filter((id) => !found.has(id));

  // Different spellings of the same stored serial count once; items already retired are left alone
  // instead of logging a duplicate retirement.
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
    {
      hubs,
      people,
      by: user.email ?? "unknown",
      now: istTimestamp(),
      newId: (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`,
    },
  );

  if (plan.errors.length) back({ error: `${plan.errors.join(" ")} Nothing was saved.` });

  if (plan.items.length) {
    await getStore().commitBatch(plan.events, plan.items);
  }

  revalidatePath("/retired");
  back({ retired: String(plan.items.length) });
}