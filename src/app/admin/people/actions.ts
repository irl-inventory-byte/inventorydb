"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/authz";
import { normalizeMobile } from "@/lib/mobile";
import { rigHomeHub } from "@/lib/rig-hub";
import { getStore } from "@/lib/store";

// Email and mobile number are required for both adding and editing.
const PersonInput = z.object({
  name: z.string().trim().min(1).max(80),
  role: z.enum(["im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic", "rsm"]),
  hub: z.string().trim().min(1),
  email: z.email("Enter a valid email address"),
  mobile: z.string().regex(/^[6-9][0-9]{9}$/, "Enter a valid 10-digit mobile number"),
});

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function parsePerson(formData: FormData) {
  return PersonInput.safeParse({
    name: String(formData.get("name") ?? ""),
    role: String(formData.get("role") ?? ""),
    hub: String(formData.get("hub") ?? ""),
    email: normalizeEmail(
      String(formData.get("email") ?? "")
    ),
    mobile: normalizeMobile(String(formData.get("mobile") ?? "")),
  });
}

/** "mobile" when the only problem is the mobile number, else "invalid". */
function problem(formData: FormData): "mobile" | "invalid" {
  return normalizeMobile(String(formData.get("mobile") ?? "")) ? "invalid" : "mobile";
}

function fail(
  error: "invalid" | "mobile" | "mobile_exists" | "email_exists" | "person_not_found"
): never {
  redirect(
    `/admin/people?${new URLSearchParams({ error })}`
  );
}

function refreshPeoplePages() {
  revalidatePath("/admin/people");
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/analytics");
  revalidatePath("/dashboard/my");
  revalidatePath("/inventory");
  revalidatePath("/handover/send");
  revalidatePath("/handover/receive");
  // The "Demo rig manager" tick decides the home tile and the Demo rigs page.
  revalidatePath("/");
  revalidatePath("/demo-rigs");
}

/**
 * ADD PERSON
 * Admin and IM only.
 * Check email against all people, including inactive records.
 */
export async function addPerson(formData: FormData) {
  const me = await requireRole("admin", "im", "ic");

  const parsed = parsePerson(formData);

  if (!parsed.success) {
    fail(problem(formData));
  }

  // IC can only add FOs.
  if (me.role === "ic" && parsed.data.role !== "fo") {
    fail("invalid");
  }

  const store = getStore();

  const [people, hubs] = await Promise.all([
    store.list("people"),
    store.list("hubs"),
  ]);

  // QC and hardware teams always work at Bangalore, whatever hub was chosen.
  const bangalore = rigHomeHub(hubs)?.hub_id;
  const input =
    (parsed.data.role === "qc" || parsed.data.role === "hardware") && bangalore
      ? { ...parsed.data, hub: bangalore }
      : parsed.data;

  // One mobile number per person.
  if (people.some((person) => (person.mobile ?? "") === input.mobile)) {
    fail("mobile_exists");
  }

  const validHub = hubs.some(
    (hub) =>
      hub.hub_id === input.hub &&
      hub.active !== "false"
  );

  if (!validHub) {
    fail("invalid");
  }

  // Ignore letter case and surrounding spaces.
  const duplicateEmail = people.some(
    (person) =>
      normalizeEmail(person.linked_user ?? "") ===
      input.email
  );

  if (duplicateEmail) {
    fail("email_exists");
  }

  await store.upsert("people", [
    {
      person_id: `p-${randomUUID()}`,
      name: input.name,
      role: input.role,
      hub: input.hub,
      linked_user: input.email,
      active: "true",
      mobile: input.mobile,
      demo_rig_manager: "",
    },
  ]);

  refreshPeoplePages();
  redirect("/admin/people?done=added");
}

/**
 * SAVE PERSON
 * Preserve person_id so existing history remains linked.
 * A person can retain their own email.
 */
export async function savePerson(formData: FormData) {
  const me = await requireRole("admin", "im", "ic");

  const personId = String(
    formData.get("person_id") ?? ""
  ).trim();

  const parsed = parsePerson(formData);

  if (!personId || !parsed.success) {
    fail(personId ? problem(formData) : "invalid");
  }

  const store = getStore();

  const [people, hubs] = await Promise.all([
    store.list("people"),
    store.list("hubs"),
  ]);

  // QC and hardware teams always work at Bangalore, whatever hub was chosen.
  const bangalore = rigHomeHub(hubs)?.hub_id;
  const input =
    (parsed.data.role === "qc" || parsed.data.role === "hardware") && bangalore
      ? { ...parsed.data, hub: bangalore }
      : parsed.data;

  const existing = people.find(
    (person) => person.person_id === personId
  );

  if (!existing) {
    fail("person_not_found");
  }

  // IC can only edit FOs, and cannot change their role.
  if (me.role === "ic" && (existing.role !== "fo" || input.role !== "fo")) {
    fail("invalid");
  }

  // Existing inactive hub assignments may be retained.
  // New assignments must use an active hub.
  const validHub = hubs.some(
    (hub) =>
      hub.hub_id === input.hub &&
      (
        hub.active !== "false" ||
        existing.hub === input.hub
      )
  );

  if (!validHub) {
    fail("invalid");
  }

  const duplicateEmail = people.some(
    (person) =>
      person.person_id !== personId &&
      normalizeEmail(person.linked_user ?? "") ===
        input.email
  );

  if (duplicateEmail) {
    fail("email_exists");
  }

  if (
    people.some(
      (person) =>
        person.person_id !== personId &&
        (person.mobile ?? "") === input.mobile
    )
  ) {
    fail("mobile_exists");
  }

  await store.upsert("people", [
    {
      person_id: personId,
      name: input.name,
      role: input.role,
      hub: input.hub,
      linked_user: input.email,
      active:
        formData.get("active") === "on"
          ? "true"
          : "false",
      mobile: input.mobile,
      // Only an admin sets the "Demo rig manager" tick (lib/rsm.ts); IM and IC saves keep it as it was.
      demo_rig_manager:
        me.role === "admin"
          ? formData.get("demo_rig_manager") === "on"
            ? "true"
            : ""
          : (existing.demo_rig_manager ?? ""),
    },
  ]);

  refreshPeoplePages();
  redirect("/admin/people?done=saved");
}