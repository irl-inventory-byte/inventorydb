"use client";

import { useState } from "react";
import { reassignRig } from "./actions";
import s from "./tracker.module.css";

type Ticket = {
  id: string; fo: string; name: string; hub: string; label: string;
  rigs: string[]; count: number; version: string;
};

export default function ReassignRig({ tickets, view, initialRig = "" }: {
  tickets: Ticket[]; view: "qc" | "im"; initialRig?: string;
}) {
  const [rig, setRig] = useState(initialRig);
  const [target, setTarget] = useState("");
  const [remove, setRemove] = useState("");
  const source = tickets.find(t => t.rigs.includes(rig));
  const choices = tickets.filter(t => source && t.hub === source.hub && t.fo !== source.fo);
  const dest = choices.find(t => t.id === target);
  const full = dest && dest.rigs.length >= dest.count;
  const options = tickets.flatMap(t => t.rigs.map(id => ({id, label:t.label})))
    .sort((a,b) => a.id.localeCompare(b.id, 'en', {numeric:true}));
  return <details id="reassign" className={s.card} open={initialRig ? true : undefined}>
    <summary style={{cursor:'pointer',fontWeight:700}}>Reassign rig</summary>
    <p className={s.muted}>Move a reservation between open FO tickets at the same hub. Release any active handover first. This does not send the rig.</p>
    {!options.length ? <p>No reserved rigs available to move.</p> : <form action={reassignRig} className={s.moveForm}>
      <input type="hidden" name="view" value={view} />
      <label className={s.field}>Rig and current FO
        <select className={s.input} name="rig" required value={source ? rig : ''} onChange={e=>{setRig(e.target.value);setTarget('');setRemove('');}}>
          <option value="">Choose a reserved rig</option>
          {options.map(o=><option key={o.id} value={o.id}>{o.id} · {o.label}</option>)}
        </select>
      </label>
      {source && !choices.length && <p>No other eligible FO tickets at this hub. Check the FO assignment and any open handovers.</p>}
      {source && choices.length>0 && <label className={s.field}>New FO and ticket
        <select className={s.input} name="to" required value={dest?.id || ''} onChange={e=>{setTarget(e.target.value);setRemove('');}}>
          <option value="">Choose the receiving ticket</option>
          {choices.map(t=><option key={t.id} value={t.id}>{t.label} · {t.rigs.length}/{t.count} rigs</option>)}
        </select>
      </label>}
      {full && <label className={s.field}>Release from {dest.name}’s reservation
        <select className={s.input} name="remove" required value={remove} onChange={e=>setRemove(e.target.value)}>
          <option value="">Choose which rig to replace</option>
          {dest.rigs.map(id=><option key={id}>{id}</option>)}
        </select>
      </label>}
      {source && dest && (!full || dest.rigs.includes(remove)) && <div key={JSON.stringify([source,dest,rig,remove])}>
        <input type="hidden" name="from" value={source.id} />
        <input type="hidden" name="sourceVersion" value={source.version} />
        <input type="hidden" name="targetVersion" value={dest.version} />
        <strong>{rig}: {source.name} → {dest.name}</strong>
        <p>{source.name} will need a replacement. {full && `${remove} will be released, not sent.`} All other reservations stay in place.</p>
        <label><input type="checkbox" name="confirm" value="yes" required /> I confirm this reassignment</label>
        <div style={{marginTop:12}}><button className={s.btn}>Confirm reassignment</button></div>
      </div>}
    </form>}
  </details>;
}
