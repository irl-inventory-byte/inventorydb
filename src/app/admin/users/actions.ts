"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import { checkUserLink, type LoginRole } from "@/lib/user-link";
import { randomUUID } from "node:crypto";
import { normalizeMobile } from "@/lib/mobile";
import { refuseIfViewOnly } from "@/lib/store/view-only";
import type { AppUser, Role } from "@/lib/schema";

// Every login role the Users forms offer (IFO added 2026-12-19 for IFO trips; an IFO login must be linked
// to their IFO in Manage people, lib/user-link.ts).
const UserInput = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  role: z.enum(["admin", "im", "rig", "fo", "ifo", "hardware", "qc", "internal", "ic", "rsm", "viewer"]), // primary role, required (viewer = view only)
  secondary: z.enum(["", "admin", "im", "rig", "fo", "ifo", "hardware", "qc", "internal", "ic", "rsm"]), // optional
  person: z.string(),
});

// Back to the Users page with the same filters (only these are kept), plus a message.
function backTo(formData: FormData, extra: Record<string, string>): string {
  const from = new URLSearchParams(String(formData.get("back") ?? ""));
  const keep: Record<string, string> = {};
  for (const k of ["q", "frole", "fstatus"]) if (from.get(k)) keep[k] = from.get(k)!;
  return `/admin/users?${new URLSearchParams({ ...keep, ...extra })}#saved`;
}

function parse(formData: FormData) {
  const fail = (code: string): never => redirect(backTo(formData, { error: code }));
  const parsed = UserInput.safeParse({
    email: String(formData.get("email") ?? "").trim(),
    role: formData.get("role"),
    secondary: String(formData.get("secondary") ?? ""),
    person: String(formData.get("person") ?? ""),
  });
  if (!parsed.success) return fail("invalid");
  const data = parsed.data;
  // The secondary role can't be the same as the primary role.
  if (data.secondary && data.secondary === data.role) fail("same");
  return { ...data, fail };
}

/**
 * The secondary role (optional). The first time, also makes sure the users tab has the "secondary_role"
 * heading; if that check fails (e.g. Google is busy) the role is still saved, as column E.
 */
let headerChecked = false;
async function secondaryFor(secondary: string) {
  if (!secondary) return "";
  if (!headerChecked) {
    try {
      await getStore().init();
      headerChecked = true;
    } catch (error) {
      console.error("Could not check the users tab headings:", error);
    }
  }
  return secondary as Role;
}

type Fail = (code: string) => never;
const norm = (value: string) => value.trim().toLowerCase();

async function linkedPerson(role: LoginRole, personId: string, email: string, fail: Fail) {
  const store = getStore();
  const people = await store.list("people");
  const linked = checkUserLink(role, personId, people);
  if (linked === undefined) return fail("person");
  if (role === "ifo" && linked) {
    const owner = people.find(p => p.person_id === linked)?.linked_user;
    if ((owner && norm(owner) !== email) || (await store.list("users")).some(u =>
      u.person_id === linked && norm(u.email) !== email)) return fail("ifoTaken");
  }
  return linked;
}

// Serialize the duplicate check and two store writes on the single app server.
let pending = Promise.resolve();
async function provision(form: FormData, email: string, fail: Fail, newUser?: AppUser) {
  await refuseIfViewOnly();
  const name = String(form.get("ifoName") ?? "").trim().replace(/\s+/g, " ");
  const raw = String(form.get("ifoMobile") ?? "").trim();
  const mobile = normalizeMobile(raw);
  const hub = String(form.get("ifoHub") ?? "").trim();
  if (!name || name.length > 80 || !mobile || !/^[+0-9 ()-]{10,24}$/.test(raw) || !hub) return fail("ifoInput");
  const save = pending.then(async () => {
    const store = getStore();
    const [users, people, hubs] = await Promise.all([store.list("users"), store.list("people"), store.list("hubs")]);
    const existing = users.find(u => norm(u.email) === email);
    if (newUser && existing) return "exists";
    const user = newUser ?? existing;
    if (!user || user.role !== "ifo" || user.active === "false" || user.person_id) return "ifoChanged";
    if (!hubs.some(h => h.hub_id === hub && h.active !== "false")) return "ifoInput";
    const matches = people.filter(p => norm(p.linked_user ?? "") === email || normalizeMobile(p.mobile ?? "") === mobile);
    const match = matches[0];
    // Only reuse an exact match, including on retry if the login write failed.
    if (match && (matches.length !== 1 || match.role !== "ifo" || match.active === "false" ||
        norm(match.linked_user) !== email || normalizeMobile(match.mobile ?? "") !== mobile ||
        norm(match.name) !== norm(name) || match.hub !== hub)) return "ifoConflict";
    if (match && users.some(u => u.person_id === match.person_id)) return "ifoTaken";
    const person_id = match?.person_id ?? `p-${randomUUID()}`;
    if (!match) await store.upsert("people", [{ person_id, name, mobile, hub, role: "ifo", active: "true", linked_user: email, demo_rig_manager: "" }]);
    await store.upsert("users", [{ ...user, person_id }]);
    return "";
  });
  pending = save.then(() => {}, () => {});
  const error = await save.catch(() => {
    console.error(JSON.stringify({ event: "ifo_profile_link_failed" }));
    return "ifoWrite";
  });
  if (error) return fail(error);
  for (const path of ["/admin/users", "/admin/people", "/ifo-trips", "/ifo-trip"]) revalidatePath(path);
  redirect(backTo(form, { saved: email }));
}

export async function createIfoForUser(form: FormData) {
  await requireRole("admin");
  const fail = (code: string): never => redirect(backTo(form, { error: code }));
  const email = z.email().safeParse(norm(String(form.get("email") ?? "")));
  if (!email.success) return fail("invalid");
  return provision(form, email.data, fail);
}

export async function addUser(formData: FormData) {
  await requireRole("admin");
  const { email, role, secondary, person, fail } = parse(formData);
  const store = getStore();
  if ((await store.list("users")).some((u) => u.email.toLowerCase() === email)) fail("exists");
  if (role === "ifo" && !person) {
    return provision(formData, email, fail, { email, role, person_id: "", active: "true", secondary_role: await secondaryFor(secondary) });
  }
  const person_id = await linkedPerson(role, person, email, fail);
  await store.upsert("users", [
    { email, role, person_id, active: "true", secondary_role: await secondaryFor(secondary) },
  ]);
  revalidatePath("/admin/users");
  redirect(backTo(formData, { saved: email }));
}

export async function saveUser(formData: FormData) {
  const me = await requireRole("admin");
  const parsed = parse(formData);
  const { email, secondary, person, fail } = parsed;
  const store = getStore();
  const saved = (await store.list("users")).find((u) => u.email.toLowerCase() === email);
  if (!saved) return fail("invalid");
  // Your own login: you may set your secondary role and linked person, but your primary role stays and you
  // stay active, so there is always an admin who can sign in. Only a primary Admin can edit their own row.
  const isSelf = email === me.email?.toLowerCase();
  if (isSelf && saved.role !== "admin") fail("self");
  const role = isSelf ? ("admin" as const) : parsed.role;
  if (isSelf && secondary === "admin") fail("same");
  const person_id = await linkedPerson(role, person, email, fail);
  await store.upsert("users", [
    {
      email,
      role,
      person_id,
      active: isSelf || formData.get("active") === "on" ? "true" : "false",
      secondary_role: await secondaryFor(secondary),
    },
  ]);
  revalidatePath("/admin/users");
  redirect(backTo(formData, { saved: email }));
}