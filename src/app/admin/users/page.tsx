import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import type { CSSProperties } from "react";
import { requireRole } from "@/lib/authz";
import { ROLE_LABELS } from "@/lib/labels";
import { getStore } from "@/lib/store";
import styles from "../admin.module.css";
import { AddUser, CreateIfo } from "./IfoFields";
import { Fragment } from "react";
import UserRow from "./UserRow";
import BackLink from "../../BackLink";
import Pager, { pageOf } from "../../Pager";

const ERRORS: Record<string, string> = {
  ifoInput: "Enter the IFO’s name, a valid 10-digit mobile number and an active hub.",
  ifoConflict: "That email or mobile is already in Manage People. Check the existing profile and select the correct IFO instead.",
  ifoTaken: "This IFO is already linked to another login. Check Manage Users before linking.",
  ifoChanged: "This login has changed. Refresh and check its role and linked person.",
  ifoWrite: "Could not finish linking. Check Manage People for the profile before retrying.",
  invalid: "Please enter a valid email and role.",
  exists: "That email already has access.",
  person: "The linked person must be an active person of the same role as the login (e.g. an IM login → an IM). Or leave Linked person as none.",
  self: "You can't change your own primary role or turn yourself off. Ask another admin. (Your secondary role and linked person you can set.)",
  same: "The secondary role must be different from the primary role.",
  secondaryperson:
    "A secondary role of IM, QC, Hardware, Rig, FO or Internal needs a linked person (handovers are recorded under that person). Choose the linked person first.",
};

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{
    error?: string | string[];
    q?: string | string[];
    frole?: string | string[];
    fstatus?: string | string[];
    saved?: string | string[];
    page?: string | string[];
  }>;
}) {
  const me = await requireRole("admin");
  const sp = await searchParams;
  const { error, q, frole, fstatus, saved } = sp;
  const text = typeof q === "string" ? q.trim().toLowerCase() : "";
  const roleFilter = typeof frole === "string" ? frole : "";
  const statusFilter = typeof fstatus === "string" ? fstatus : "";
  const store = getStore();
  const [users, people, allHubs] = await Promise.all([store.list("users"), store.list("people"), store.list("hubs")]);
  const hubs = allHubs.filter(h => h.active !== "false").map(({ hub_id, name }) => ({ hub_id, name }));
  users.sort((a, b) => a.email.localeCompare(b.email));
  // Logins link to an IM or a rig team member; the server checks the role matches the login's role.
  const linkable = people
    .filter((p) => ["im", "rig", "fo", "ifo", "hardware", "qc", "internal"].includes(p.role) && p.active !== "false")
    .sort((a, b) => a.name.localeCompare(b.name));

  // Filter: search (email or linked person), role (primary or secondary), active / inactive.
  const nameOf = new Map(people.map((p) => [p.person_id, p.name]));
  const shown = users.filter((u) => {
    const active = u.active !== "false";
    if (statusFilter === "active" && !active) return false;
    if (statusFilter === "inactive" && active) return false;
    if (roleFilter === "two" && !u.secondary_role) return false;
    if (roleFilter && roleFilter !== "two" && u.role !== roleFilter && u.secondary_role !== roleFilter) return false;
    if (text && !`${u.email} ${nameOf.get(u.person_id) ?? ""}`.toLowerCase().includes(text)) return false;
    return true;
  });
  const filtered = !!(text || roleFilter || statusFilter);
  // 100 rows at a time: every user row carries a full people dropdown, so all rows made the page ~700 KB.
  const usersPage = pageOf(shown, sp.page, 100);
  const pageParams = { ...(text && { q: text }), ...(roleFilter && { frole: roleFilter }), ...(statusFilter && { fstatus: statusFilter }) };
  // Kept after each save, so the list stays filtered.
  const back = new URLSearchParams({
    ...(text && { q: text }),
    ...(roleFilter && { frole: roleFilter }),
    ...(statusFilter && { fstatus: statusFilter }),
  }).toString();
  const savedUser = typeof saved === "string" ? users.find((u) => u.email.toLowerCase() === saved.toLowerCase()) : undefined;
  const banner: CSSProperties = { position: "sticky", top: 8, zIndex: 5, boxShadow: "0 2px 8px rgba(0,0,0,.12)" };

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Users</h1>
      <p className={styles.muted}>
        Only these Google accounts can sign in. Admins and IMs can send and receive items. Rig can view the
        dashboard and inventory. Linked person is optional; when it is set, it must be a person of the same
        role. Changes apply straight away. Deactivate instead of deleting.
      </p>
      <p className={styles.muted}>
        <strong>Primary role</strong> is required. <strong>Secondary role</strong> is optional: give it only to
        people who do two jobs (e.g. Admin + QC, or IM + QC). They can then switch between the two roles from Home
        or the Dashboard (role buttons next to the name). Only admins can set it, and an admin can also set their own
        secondary role and linked person (not their own primary role or Active).
      </p>
      {/* Stays at the top of the screen while scrolling, so a save or a problem is always seen. */}
      <div id="saved" />
      {typeof error === "string" && ERRORS[error] && (
        <p className={styles.error} role="alert" style={banner}>
          Not saved: {ERRORS[error]}
        </p>
      )}
      {savedUser && !error && (
        <p className={styles.ok} role="status" style={banner}>
          Saved {savedUser.email}: {ROLE_LABELS[savedUser.role] ?? savedUser.role}
          {savedUser.secondary_role ? ` + ${ROLE_LABELS[savedUser.secondary_role as keyof typeof ROLE_LABELS] ?? savedUser.secondary_role}` : ""}
          {savedUser.role === "ifo" && savedUser.person_id && ` · Linked to ${nameOf.get(savedUser.person_id) ?? "IFO"}`}
          {savedUser.active === "false" ? " (inactive)" : ""}. It applies straight away.
        </p>
      )}

      <AddUser key={typeof saved === "string" ? saved : "new"} back={back} hubs={hubs} people={linkable.map(({ name, role, person_id }) => ({ name, role, person_id }))} />

      <h2 style={{ marginTop: 24 }}>Find a user</h2>
      <FilterForm action="/admin/users" className={styles.row}>
        <input name="q" type="text" defaultValue={text} placeholder="Search email or name" aria-label="Search email or name" />
        <select name="frole" defaultValue={roleFilter} aria-label="Role">
          <option value="">All roles</option>
          <option value="im">IM</option>
          <option value="rig">Rig</option>
          <option value="fo">FO</option>
          <option value="ifo">IFO</option>
          <option value="hardware">Hardware team</option>
          <option value="qc">QC team</option>
          <option value="internal">Internal team</option>
          <option value="ic">IC</option>
      <option value="rsm">RSM (demo rigs)</option>
          <option value="admin">Admin</option>
          <option value="viewer">Viewer (view only)</option>
          <option value="two">Has a secondary role</option>
        </select>
        <select name="fstatus" defaultValue={statusFilter} aria-label="Status">
          <option value="">Active and inactive</option>
          <option value="active">Active only</option>
          <option value="inactive">Inactive only</option>
        </select>
        <button type="submit">Filter</button>
        {filtered && <Link href="/admin/users">Clear filter</Link>}
      </FilterForm>
      <p className={styles.muted}>
        Showing {shown.length} of {users.length} users. A role matches the primary or the secondary role.
      </p>

      <Pager path="/admin/users" params={pageParams} param="page" anchor="users-list" page={usersPage.page} pages={usersPage.pages} start={usersPage.start} shown={usersPage.rows.length} total={usersPage.total} />
      <div className={styles.list} id="users-list">
        {shown.length === 0 && <p className={styles.muted}>No users match this filter.</p>}
        {usersPage.rows.map((u) => (
          <Fragment key={`${u.email}|${u.role}|${u.secondary_role}|${u.person_id}|${u.active}`}>
          <UserRow
            user={u}
            linkable={linkable}
            isMe={u.email.toLowerCase() === me.email?.toLowerCase()}
            back={back}
          />
          {u.role === "ifo" && !u.person_id && u.active !== "false" && (
            <CreateIfo email={u.email} back={back} hubs={hubs} />
          )}
          </Fragment>
        ))}
      </div>
    </main>
  );
}