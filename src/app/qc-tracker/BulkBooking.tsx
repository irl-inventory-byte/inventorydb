"use client";

import { useState } from "react";
import DateTimeField from "./DateTimeField";
import FoPicker from "./FoPicker";
import KitFields from "./KitFields";
import s from "./tracker.module.css";

type Fo = { id: string; label: string };
type Hub = { id: string; name: string };
type Kit = { key: string; name: string; perRig: number };

/**
 * Bulk booking: many FOs at once. Each row is one booking (kit follows the number of rigs). Rows are
 * sent as fo_<n>, hub_<n>, rigs_<n>, report_at_<n>, note_<n>; empty rows are skipped.
 */
export default function BulkBooking({ fos, hubs, today, kit, action }: {
  fos: Fo[]; hubs: Hub[]; today: string; kit: Kit[]; action: (fd: FormData) => Promise<void>;
}) {
  const [rows, setRows] = useState<number[]>([0, 1, 2]);
  const [next, setNext] = useState(3);
  const add = (n: number) => {
    setRows((r) => [...r, ...Array.from({ length: n }, (_, i) => next + i)].slice(0, 50));
    setNext((x) => x + n);
  };
  return (
    <form action={action} className={s.card}>
      <h2 style={{ margin: 0 }}>Bulk booking</h2>
      <input type="hidden" name="rows" value={rows.length} />
      {rows.map((key, i) => (
        <div key={key} className={s.bulkItem}>
        <div className={s.bulkRow}>
          <b className={s.small}>{i + 1}</b>
          <label className={s.field}>FO
            <FoPicker fos={fos} name={`fo_${i}`} />
          </label>
          <label className={s.field}>Location
            <select name={`hub_${i}`} defaultValue="">
              <option value="">Choose</option>
              {hubs.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </label>
          <label className={s.field}>Rigs
            <input name={`rigs_${i}`} type="number" min={0} max={20} defaultValue="1" />
          </label>
          <DateTimeField name={`report_at_${i}`} label="Reporting (HH:mm)" today={today} initial="" />
          <div>
            <label className={s.field}>Business / location
              <input name={`business_${i}`} maxLength={120} placeholder="Business and branch" />
            </label>
            <label className={s.field}>Note
              <input name={`note_${i}`} maxLength={500} />
            </label>
          </div>
          <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} aria-label={`Remove row ${i + 1}`} onClick={() => setRows((r) => r.filter((k) => k !== key))} disabled={rows.length === 1}>✕</button>
        </div>
        <KitFields kit={kit} initial={kit.map((k) => k.perRig)} touched={false} suffix={`_${i}`} rigsName={`rigs_${i}`} />
        </div>
      ))}
      <div className={s.row}>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} onClick={() => add(1)}>+ Add row</button>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} onClick={() => add(5)}>+ Add 5 rows</button>
      </div>
      <p className={`${s.muted} ${s.small}`}>Item counts follow the number of rigs; change any of them. Rigs 0 = only other items: that booking skips QC and goes straight to the IM. With rigs, it goes to QC. Empty rows are skipped; rows with a problem are listed after you press Create all, and the rest are still booked.</p>
      <div className={s.row}><button className={s.btn}>Create all</button></div>
    </form>
  );
}
