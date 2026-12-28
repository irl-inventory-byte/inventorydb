'use client';

import { useState } from 'react';
import s from './tracker.module.css';

export type EquipmentDay = { planned: number[]; issued: number[] };

export default function EquipmentTable({ days, names, from, to }: {
  days: Record<string, EquipmentDay>; names: string[]; from: string; to: string;
}) {
  const [start, setStart] = useState(from);
  const [end, setEnd] = useState(to);
  const invalid = start && end && start > end;
  const selected = Object.entries(days).filter(([day]) => (!start || day >= start) && (!end || day <= end));
  return <section aria-labelledby="equipment-heading">
    <h2 className={s.secHead} id="equipment-heading">Equipment (selected dates)</h2>
    <div className={`${s.row} ${s.equipmentDates}`}>
      <label className={s.field}>From<input type="date" value={start} onChange={e=>setStart(e.target.value)} /></label>
      <label className={s.field}>To<input type="date" value={end} onChange={e=>setEnd(e.target.value)} /></label>
      <button type="button" className={`${s.btn} ${s.ghost}`} onClick={()=>{setStart(from);setEnd(to);}}>Reset dates</button>
    </div>
    <p className={`${s.muted} ${s.small}`}>FO reporting dates (IST). Choose the same date for one day. Planned counts bookings; issued counts issued bookings only.</p>
    {invalid ? <p role="alert" className={s.alert}>To must be on or after From.</p> :
      <div className={s.tableWrap} aria-live="polite">
        <table className={s.table}>
          <thead><tr><th>Item</th><th>Planned</th><th>Issued</th></tr></thead>
          <tbody>
            {!selected.length ? <tr><td colSpan={3}>No bookings for these dates and filters.</td></tr> : names.map((name, i) => (
              <tr key={name}><td>{name}</td>
                <td>{selected.reduce((sum,[,d])=>sum+d.planned[i],0)}</td>
                <td>{selected.reduce((sum,[,d])=>sum+d.issued[i],0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
  </section>;
}
