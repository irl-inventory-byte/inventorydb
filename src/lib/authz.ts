import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth, normalizeRole } from "@/auth";
import { ACTIVE_ROLE_COOKIE, activeRole } from "./roles";
import type { Role } from "./schema";
import { getStore } from "./store";
import { resolveLinkedPerson, type LoginRole } from "./user-link";
import { cache } from "react";
import { isDemoRigViewer } from "./rsm";

/**
 * The login's roles as they are in the users tab NOW, so a role an admin changes (primary or secondary)
 * applies straight away, without signing out. Falls back to the roles saved at sign-in if the tab can't be read.
 */
async function currentRoles(
  email: string | null | undefined,
  atSignIn: { role: Role; secondaryRole?: Role; personId?: string },
): Promise<{ role: Role; secondaryRole?: Role; personId?: string }> {
  try {
    const store = getStore();
    // "users" and "people" don't depend on each other, so fetch them together instead of one after the
    // other — this runs on every page (via requireRole), so the two round trips used to stack serially
    // on every single navigation.
    const [users, people] = await Promise.all([store.list("users"), store.list("people")]);
    const row = users.find(
      (u) => u.email.toLowerCase() === String(email ?? "").toLowerCase() && u.active !== "false",
    );
    const primary = normalizeRole(row?.role);
    if (!row || !primary) return atSignIn;
    const secondary = normalizeRole(row.secondary_role);
    // The linked person NOW too, so a link set on the Users page works without signing out.
    // If there is no link for the primary role, the second role may find one by email
    // (e.g. an Admin who is also QC: the QC person in People whose email is this login).
    // The saved link is tried for both roles (e.g. a Rig login whose second role is QC, linked to a QC person).
    const personId =
      resolveLinkedPerson({ ...row, role: primary as LoginRole }, people) ||
      (secondary ? resolveLinkedPerson({ ...row, role: secondary as LoginRole }, people) : "");
    return { role: primary, secondaryRole: secondary && secondary !== primary ? secondary : undefined, personId };
  } catch {
    return atSignIn;
  }
}

/**
 * Use at the top of server pages and actions. Redirects if not signed in or not allowed.
 * `role` is the role the person is acting in right now: their primary role, or their secondary role if
 * they switched to it (see lib/roles.ts). `primaryRole` and `secondaryRole` are their two roles, read from the
 * users tab on each request (cached for a few seconds), so changes on the Users page apply immediately.
 */
export async function requireRole(...roles: Role[]) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const live = await currentRoles(session.user.email, session.user);
  const primaryRole = live.role;
  const secondaryRole = live.secondaryRole;
  const chosen = (await cookies()).get(ACTIVE_ROLE_COOKIE)?.value;
  const picked = activeRole(primaryRole, secondaryRole, chosen);
  // VIEWER (view only): sees every page as an admin would; every save is refused by the store itself
  // (lib/store/view-only.ts), so lookups that run as server actions still work.
  const viewOnly = picked === "viewer";
  const role: Role = viewOnly ? "admin" : picked;
  if (roles.length && !roles.includes(role)) redirect("/?denied=1");
  return { ...session.user, personId: viewOnly ? "" : live.personId ?? session.user.personId, role, primaryRole, secondaryRole, viewOnly };
}

/**
 * True when the current request comes from a view-only login. False outside a request (background
 * jobs, startup) and when nobody is signed in, so those writes go through as before.
 */
export async function isViewOnlyRequest(): Promise<boolean> {
  let session;
  try {
    await headers(); // throws outside a request
    session = await auth();
  } catch {
    return false;
  }
  if (!session?.user) return false;
  const live = await currentRoles(session.user.email, session.user);
  const chosen = (await cookies()).get(ACTIVE_ROLE_COOKIE)?.value;
  return activeRole(live.role, live.secondaryRole, chosen) === "viewer";
}
/**
 * Whether this request may see demo rigs (IC-D…) at all: Varun's login, the two listed emails, or an RSM (who sees
 * only their own page). False outside a request (background jobs, Slack alerts) and when nobody is signed in.
 * Read by the store's privacy guard (lib/store/demo-privacy.ts) on every item / event read, so cached per request.
 */
export const canSeeDemoRigsNow = cache(async (): Promise<boolean> => {
  let session;
  try {
    await headers(); // throws outside a request
    session = await auth();
  } catch {
    return false;
  }
  if (!session?.user) return false;
  const live = await currentRoles(session.user.email, session.user);
  const chosen = (await cookies()).get(ACTIVE_ROLE_COOKIE)?.value;
  if (activeRole(live.role, live.secondaryRole, chosen) === "rsm") return true;
  const people = await getStore().list("people");
  return isDemoRigViewer({ email: session.user.email, personId: live.personId }, people);
});

/** The only login allowed to open the Move database page (switching databases is a one-person job). */
export const DATABASE_MOVE_OWNER = "mjoshi@ailabs.instawork.com";

export function isDatabaseMoveOwner(email: string | null | undefined) {
  return String(email ?? "").trim().toLowerCase() === DATABASE_MOVE_OWNER;
}

/** Like requireRole("admin"), and the login must be DATABASE_MOVE_OWNER. */
export async function requireDatabaseMoveOwner() {
  const user = await requireRole("admin");
  if (!isDatabaseMoveOwner(user.email)) redirect("/?denied=1");
  return user;
}
