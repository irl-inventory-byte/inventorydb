"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import type { Hub, Person } from "@/lib/schema";
import { ROLE_LABELS } from "@/lib/labels";
import { addUser, createIfoForUser } from "./actions";
import styles from "../admin.module.css";

type Props = { hubs: Pick<Hub, "hub_id" | "name">[]; back: string };

function Fields({ hubs }: Pick<Props, "hubs">) {
  return <fieldset className={styles.ifoFields}>
    <legend>Create and link IFO profile</legend>
    <label>IFO name<input name="ifoName" required maxLength={80} autoComplete="off" /></label>
    <label>Mobile number<input name="ifoMobile" type="tel" required maxLength={24} placeholder="10-digit number" /></label>
    <label>Hub<select name="ifoHub" required defaultValue="">
      <option value="">Select hub</option>
      {hubs.map(h => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
    </select></label>
  </fieldset>;
}

function Submit({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending}>{pending ? "Saving…" : label}</button>;
}

export function CreateIfo({ email, back, hubs }: Props & { email: string }) {
  return <form action={createIfoForUser} className={`${styles.row} ${styles.ifoForm}`}>
    <input type="hidden" name="email" value={email} />
    <input type="hidden" name="back" value={back} />
    <Fields hubs={hubs} />
    <Submit label="Create & link IFO" />
  </form>;
}

export function AddUser({ back, hubs, people }: Props & { people: Pick<Person, "name" | "role" | "person_id">[] }) {
  const [role, setRole] = useState("im");
  const ifo = role === "ifo";
  const [person, setPerson] = useState("");
  const roleSelect = () => (
    <select name="role" value={role} aria-label="Primary role" onChange={e => {
      setRole(e.target.value);
      setPerson("");
    }}>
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
    </select>
  );
  const secondarySelect = () => (
    <select name="secondary" defaultValue="" aria-label="Secondary role">
      <option value="">Secondary role: none</option>
      <option value="im">Secondary: IM</option>
      <option value="rig">Secondary: Rig</option>
      <option value="fo">Secondary: FO</option>
      <option value="ifo">Secondary: IFO</option>
      <option value="hardware">Secondary: Hardware team</option>
      <option value="qc">Secondary: QC team</option>
      <option value="internal">Secondary: Internal team</option>
      <option value="ic">Secondary: IC</option>
      <option value="rsm">Secondary: RSM</option>
      <option value="admin">Secondary: Admin</option>
    </select>
  );
  return <form action={addUser} className={`${styles.row} ${styles.ifoForm}`}>
    <input type="hidden" name="back" value={back} />
    <input name="email" type="email" placeholder="Google email" aria-label="Google email" required />
    {roleSelect()}
    {secondarySelect()}
    <select name="person" aria-label="Linked person" value={person} onChange={e => setPerson(e.target.value)}>
      <option value="">{ifo ? "Create new IFO" : "Linked person: none"}</option>
      {people.filter(p => !ifo || p.role === "ifo").map(p => (
        <option key={p.person_id} value={p.person_id}>{p.name} ({ROLE_LABELS[p.role]})</option>
      ))}
    </select>
    {ifo && !person && <Fields hubs={hubs} />}
    <Submit label={ifo && !person ? "Add user & link IFO" : "Add user"} />
  </form>;
}
