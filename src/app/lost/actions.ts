"use server";

import { randomUUID } from "node:crypto";
import { newId } from "@/lib/new-id";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { storeForAll } from "@/lib/access";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { planCorrection } from "@/lib/correction";
import { collectIds } from "@/lib/scan";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import { linkReportFiles, saveReportFiles } from "@/lib/report-files";

/** Lost items: Admin and IM can add a free-text investigation note to a lost (or broken) item. */
export async function addLostNote(formData: FormData) {
  const user = await requireRole("admin", "im");

  const itemId = String(formData.get("item") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim().slice(0, 2000);
  const statusRaw = String(formData.get("status") ?? "lost").trim();
  const status = statusRaw === "damaged" ? "damaged" : "lost";
  const back = (q: Record<string, string>) => redirect(`/lost?${new URLSearchParams({ status, ...q })}`);

  if (!itemId) back({ error: "Missing item." });
  if (note.length < 3) back({ error: "Add a note (at least 3 characters).", item: itemId });

  const store = getStore();
  const found = await store.getItemsByIds([itemId]);
  if (!found.has(itemId)) back({ error: "This item was not found." });

  const people = await store.list("people");

  await store.appendRows("lost_notes", [
    {
      note_id: `ln-${randomUUID().slice(0, 8)}`,
      item_id: itemId,
      note,
      recorded_at: istTimestamp(),
      recorded_by: (user.email ?? "unknown").toLowerCase(),
      recorded_by_name: displayName(people, user.personId ?? "") || user.name || user.email || "",
    },
  ]);
  revalidatePath("/lost");
  back({ saved: "1", item: itemId });
}

/**
 * Report lost/broken by scan: Admin and IM scan (or paste) one or more item codes and give a
 * required note. Reuses the same Correction machinery as the Inventory page's Correct form (a
 * "correct" event is what lostList() reads as the original report), just scoped to one target
 * status and with no hub/holder fields to fill in.
 *
 * Photos (any format) and PDFs are required (see ProofFiles.tsx): each file is stored once in
 * report_files (lib/report-files.ts) and one lost_attachments row per item per file links to it.
 */
export async function reportLostScan(formData: FormData) {
  const user = await requireRole("admin", "im");

  const statusRaw = String(formData.get("status") ?? "lost").trim();
  const status = statusRaw === "damaged" ? "damaged" : "lost";
  const label = status === "damaged" ? "broken" : "lost";
  const back = (q: Record<string, string>) => redirect(`/lost?${new URLSearchParams({ status, ...q })}`);

  const note = String(formData.get("note") ?? "").trim().slice(0, 2000); // "Reason" on the form
  if (note.length < 3) back({ error: "Add a reason (at least 3 characters) saying why.", status });

  const ids = collectIds(String(formData.get("scanned") ?? ""));
  if (!ids.length) back({ error: "Scan or enter at least one item." });

  // Date: when it actually happened (can be backdated). Blank = right now. A date alone (no time of
  // day known) is recorded at noon IST so it sorts sensibly next to same-day timestamped events.
  const dateRaw = String(formData.get("occurredAt") ?? "").trim();
  const occurredAt = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? `${dateRaw}T12:00:00+05:30` : istTimestamp();

  // Amount: this report's cost figure (defaults to the item's stored price if left blank).
  const amountRaw = String(formData.get("amount") ?? "").trim();
  const amount = amountRaw === "" ? undefined : String(Math.max(0, Number(amountRaw) || 0));

  // Person(s): one or more people (picked from the People list, optionally narrowed by role in the
  // UI) who had the item, for when the system has no holder on record (the common case — most
  // lost/broken items show as "In stock" with nobody checked out). Resolved to display names below,
  // once the people list is fetched.
  const personIds = formData.getAll("personIds").map((v) => String(v).trim()).filter(Boolean);

  // City/hub: where it actually happened, if different from the item's current hub. A hub_id
  // chosen from the dropdown (grouped by city); blank keeps each item's current hub.
  const hub = String(formData.get("hub") ?? "").trim();

  const store = storeForAll(user.role);
  const found = await store.getItemsByIds(ids);
  const missing = ids.filter((id) => !found.has(id));

  // Different spellings of the same stored serial count once; items already at the target status
  // are left alone instead of logging a duplicate report.
  const targets = [...new Map(ids.filter((id) => found.has(id)).map((id) => [found.get(id)!.item_id, found.get(id)!])).values()];
  const already = targets.filter((t) => t.status === status).length;
  const toReport = targets.filter((t) => t.status !== status);

  if (!toReport.length) {
    back({
      error: missing.length
        ? `Not found: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}. Nothing was saved.`
        : `Already marked ${label}. Nothing was saved.`,
    });
  }

  const [hubs, people] = await Promise.all([store.list("hubs"), store.list("people")]);

  const plan = planCorrection(
    toReport,
    { status, hub, holder: "", homeHub: "", note },
    {
      hubs,
      people,
      by: user.email ?? "unknown",
      now: istTimestamp(),
      newId,
    },
  );

  if (plan.errors.length) back({ error: `${plan.errors.join(" ")} Nothing was saved.` });

  // Resolve the chosen person_id(s) to display names, then join multiple names into one string.
  const nameOf = new Map(people.map((p) => [p.person_id, p.name]));
  const personNames = personIds.map((id) => nameOf.get(id)).filter((n): n is string => Boolean(n));
  const personName = personNames.join(", ");

  // Apply the date / amount / person fields, which planCorrection doesn't know about.
  for (const e of plan.events) {
    if (e.action !== "correct") continue;
    e.occurred_at = occurredAt;
    if (personName) e.from_person = personName;
  }
  if (amount !== undefined) {
    for (const item of plan.items) item.price = amount;
  }

  if (plan.items.length) {
    // Proof files (any photo format or PDF, kept as uploaded): stored once, linked to each item below.
    const saved = await saveReportFiles(formData, user.email ?? "unknown");
    if (saved.error) back({ error: `${saved.error} Nothing was saved.` });
    if (!saved.files.length) back({ error: "Attach at least one photo or PDF. Nothing was saved." });
    const recordedByName = displayName(people, user.personId ?? "") || user.name || user.email || "";
    await getStore().commitBatch(plan.events, plan.items);
    await linkReportFiles(plan.items.map((i) => i.item_id), saved.files, user.email ?? "unknown", recordedByName);
    revalidatePath("/lost");
    revalidatePath("/dashboard");
    revalidatePath("/inventory");
  }

  back({ reported: String(plan.items.length), already: String(already), missing: String(missing.length) });
}