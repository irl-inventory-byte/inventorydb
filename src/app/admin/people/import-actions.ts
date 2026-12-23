"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/authz";
import { planPeopleImport } from "@/lib/import-people";
import { getStore } from "@/lib/store";

export type ImportState =
  | { stage: "idle" }
  | {
      stage: "preview";
      adds: { name: string; role: string; hub: string; login: string }[];
      skipped: string[];
      errors: string[];
    }
  | { stage: "done"; added: number; skipped: number; logins: number };

// One action for both buttons. "preview" only checks; "commit" re-checks the same text and saves,
// and refuses to save anything while any row has an error.
export async function runImport(_prev: ImportState, formData: FormData): Promise<ImportState> {
  const me = await requireRole("admin", "im");
  const text = String(formData.get("text") ?? "");
  // "Also give each a login" (Admin only, user 2026-12-22): a Manage users row with the same role for every
  // added person with an email that has no login yet. An existing login with that email is left as it is
  // (it links to the new person by email, lib/user-link.ts).
  const withLogins = me.role === "admin" && formData.get("logins") === "on";
  const store = getStore();
  const [hubs, people, users] = await Promise.all([
    store.list("hubs"),
    store.list("people"),
    withLogins ? store.list("users") : Promise.resolve([]),
  ]);
  const plan = planPeopleImport(text, hubs, people, () => `p-${randomUUID().slice(0, 8)}`);
  const hasLogin = new Set(users.map((u) => u.email.trim().toLowerCase()));
  const loginFor = (email: string) => (!withLogins || !email ? "" : hasLogin.has(email) ? "has a login already" : "new login");
  const newLogins = plan.adds.filter((p) => loginFor(p.linked_user) === "new login");

  if (formData.get("intent") === "commit" && plan.errors.length === 0 && plan.adds.length > 0) {
    await store.upsert("people", plan.adds);
    if (newLogins.length) {
      await store.upsert(
        "users",
        newLogins.map((p) => ({ email: p.linked_user, role: p.role, person_id: p.person_id, active: "true", secondary_role: "" })),
      );
      revalidatePath("/admin/users");
    }
    revalidatePath("/admin/people");
    return { stage: "done", added: plan.adds.length, skipped: plan.skipped.length, logins: newLogins.length };
  }

  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  return {
    stage: "preview",
    adds: plan.adds.map((p) => ({
      name: p.name,
      role: p.role,
      hub: hubName.get(p.hub) ?? p.hub,
      login: loginFor(p.linked_user),
    })),
    skipped: plan.skipped,
    errors: plan.errors,
  };
}
