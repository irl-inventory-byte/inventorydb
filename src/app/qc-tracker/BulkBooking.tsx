"use client";

import { useLayoutEffect, useRef, useState, useTransition } from "react";
import type { createBulkBookings } from "./actions";
import { MAX_BULK_ROWS } from "./bulk-booking-limit";
import DateTimeField from "./DateTimeField";
import { BookingOfficer, useBookingReview } from "./BookingReview";
import type { BookingFo as Fo, Location as Hub } from "./booking-roster";
import KitFields from "./KitFields";
import s from "./tracker.module.css";

type Kit = { key: string; name: string; perRig: number };

/**
 * Bulk booking: many FOs at once. Each row is one booking (kit follows the number of rigs). Rows are
 * sent as fo_<n>, hub_<n>, rigs_<n>, report_at_<n>, note_<n>; empty rows are skipped.
 */
export default function BulkBooking({ fos, hubs, kit, action }: {
  fos: Fo[]; hubs: Hub[]; kit: Kit[]; action: typeof createBulkBookings;
}) {
  const { ask, modal } = useBookingReview();
  const [rows, setRows] = useState<number[]>([0, 1, 2]);
  const [next, setNext] = useState(3);
  const form = useRef<HTMLFormElement>(null);
  const pendingFocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    pendingFocus.current = null;
    form.current?.querySelectorAll<HTMLInputElement>('input[role="combobox"]')[index]?.focus();
  }, [rows]);
  const remaining = MAX_BULK_ROWS - rows.length;
  const full = remaining === 0;
  const batch = Math.min(5, remaining);
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState("");
  const [errors, setErrors] = useState<Record<number, string>>({});
  const add = (n: number) => {
    pendingFocus.current = rows.length;
    setRows((r) => [...r, ...Array.from({ length: n }, (_, i) => next + i)].slice(0, MAX_BULK_ROWS));
    setNext((x) => x + n);
  };
  return (
    <form ref={form} method="post" className={s.card} inert={pending} onSubmit={(event) => {
      // Avoid React's automatic form reset: the hub, rigs and notes are uncontrolled.
      event.preventDefault();
      if (pending) return;
      const data = new FormData(event.currentTarget);
      const entries = rows.flatMap((_, i) => {
        const id = data.get(`fo_${i}`);
        const business = data.get(`business_${i}`);
        return id ? [{ context: `Row ${i + 1}${business ? ` · ${business}` : ""}`, fo: fos.find(f => f.id === id) }] : [];
      });
      if (!entries.length) return setMessage("Fill in at least one row.");
      ask(data, entries, () => startTransition(async () => {
        const result = await action(data);
        setMessage(result.message);
        setErrors(Object.fromEntries(result.failed.map(({ index, reason }) => [rows[index], `Submitted row ${index + 1}: ${reason}`])));
        if (result.failed.length) {
          // Keep each rejected row mounted under its original key as fields renumber.
          setRows(result.failed.map(({ index }) => rows[index]));
        }
      }));
    }}>
      {modal}
      <h2 style={{ margin: 0 }}>Bulk booking</h2>
      {message && <p role="alert" className={s.bandError}>{message}</p>}
      <input type="hidden" name="rows" value={rows.length} />
      {rows.map((key, i) => (
        <BookingRow key={key} i={i} fos={fos} hubs={hubs} kit={kit} only={rows.length === 1}
          error={errors[key]} remove={() => setRows((r) => r.filter((k) => k !== key))} />
      ))}
      <div className={`${s.row} ${s.bulkAdd}`}>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} disabled={full} onClick={() => add(1)}>+ Add row</button>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} disabled={full} onClick={() => add(batch)}>
          {full || batch === 5 ? "+ Add 5 rows" : `+ Add last ${batch} ${batch === 1 ? "row" : "rows"}`}
        </button>
        <span role="status" className={s.small}>
          {rows.length} of {MAX_BULK_ROWS} rows{full && <strong> — Limit reached. Remove a row to add another.</strong>}
        </span>
      </div>
      <p className={`${s.muted} ${s.small}`}>Item counts follow the number of rigs; change any of them. Rigs 0 = only other items: that booking skips QC and goes straight to the IM. With rigs, it goes to QC. Empty rows are skipped. Complete or clear partial rows before pressing Create all. If a booking fails on save, the others are still booked.</p>
      <div className={s.row}><button className={s.btn} disabled={pending}>{pending ? "Creating…" : "Create all"}</button></div>
    </form>
  );
}

function BookingRow({ i, fos, hubs, kit, only, remove, error }: {
  i: number; fos: Fo[]; hubs: Hub[]; kit: Kit[]; only: boolean; remove: () => void; error?: string;
}) {
  // Track only user changes, not automatic kit updates. Drop the row index
  // from names so clearing a field still works after removing a previous row.
  const [filled, setFilled] = useState<Set<string>>(() => new Set());
  const required = filled.size > 0;
  function mark(key: string, present: boolean) {
    setFilled(previous => {
      const next = new Set(previous);
      if (present) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  return (
    <div className={s.bulkItem} onChange={(event) => {
      const field = event.target as HTMLInputElement | HTMLSelectElement;
      // The visible FO, reporting date and time are unnamed (text, date, text).
      const key = field.name.replace(/_\d+$/, "") || field.getAttribute("role") || field.type;
      const item = kit.find(k => key === `kit_${k.key}`);
      const blank = item ? String(item.perRig) : key === "rigs" ? "1" : "";
      mark(key, field.value !== blank);
    }}>
      {error && <p role="alert" className={s.error}>Not created: {error}</p>}
      <div className={s.bulkRow}>
        <b className={s.bulkIndex}>{i + 1}</b>
        <div className={s.bulkMain}>
          <BookingOfficer fos={fos} hubs={hubs} suffix={`_${i}`} required={required} mark={present => mark("combobox", present)} />
          <label className={s.field}>Rigs
            <input name={`rigs_${i}`} type="number" min={0} max={20} defaultValue="1" />
          </label>
          <DateTimeField name={`report_at_${i}`} label="Reporting (HH:mm)" initial="" required={required} />
        </div>
        <div className={s.bulkDetails}>
          <label className={s.field}>Business / location
            <input name={`business_${i}`} maxLength={120} placeholder="Business and branch" />
          </label>
          <label className={s.field}>Note
            <input name={`note_${i}`} maxLength={500} placeholder="Optional note for QC or IM" />
          </label>
        </div>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} aria-label={`Remove row ${i + 1}`} onClick={remove} disabled={only}>✕</button>
      </div>
      <KitFields kit={kit} initial={kit.map((k) => k.perRig)} touched={false} suffix={`_${i}`} rigsName={`rigs_${i}`} />
    </div>
  );
}
