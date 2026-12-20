/**
 * Logins that may always sign in as Viewer (view only), even when they are not on the Users page.
 * A row for the same email on the Users page wins (so an admin can change or switch off the role).
 * Requested 2026-12-16: testinstawork1@gmail.com, view access to everything.
 */
export const BUILT_IN_VIEWERS = ["testinstawork1@gmail.com"];

export function builtInViewer(email: string) {
  const e = email.trim().toLowerCase();
  return BUILT_IN_VIEWERS.includes(e) ? { email: e, role: "viewer", secondary_role: "", person_id: "", active: "true" } : undefined;
}
