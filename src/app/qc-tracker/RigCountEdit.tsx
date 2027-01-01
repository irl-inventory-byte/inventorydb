"use client";

import { useState } from "react";
import { changeRigCount } from "./actions";
import s from "./tracker.module.css";

type Props = {
  booking: string;
  version: string;
  count: number;
  reserved: string[];
  team: "ops" | "qc";
  min: number;
  max: number;
};

export default function RigCountEdit({booking, version, count, reserved, team, min, max}: Props) {
  const qc = team === "qc";
  const [value, setValue] = useState(String(qc ? min : count));
  const total = Number(value);
  const release = total >= min ? Math.max(0, reserved.length - total) : 0;
  return <details className={s.disclosure}>
    <summary>{qc ? "Reduce rig count" : "Edit rig count"}</summary>
    <form action={changeRigCount} data-ticket-action="changeRigCount" className={s.rigConfirm}>
      <input type="hidden" name="id" value={booking} />
      <input type="hidden" name="from" value={team} />
      <input type="hidden" name="allocationVersion" value={version} />
      <label className={s.field}>New rig count (currently {count})
        <input type="number" name="rigs" required min={min} max={max} value={value}
          onChange={e => setValue(e.target.value)} className={s.input} />
      </label>
      {release > 0 ? <fieldset className={s.rigRelease}>
        <legend>Choose {release} reserved {release === 1 ? "rig" : "rigs"} to release</legend>
        {reserved.map(id => <label key={id}>
          <input type="checkbox" name="returnRig" value={id} /> {id}
        </label>)}
      </fieldset> : <span>All reserved rigs stay on this ticket.</span>}
      <span className={s.small}>Standard kit quantities adjust with the count. Preparation must be confirmed before handover.</span>
      <label className={s.field}>Reason for the change
        <input name="reason" required maxLength={300} className={s.input} />
      </label>
      <button className={`${s.btn} ${s.sm}`}>Save rig count</button>
    </form>
  </details>;
}
