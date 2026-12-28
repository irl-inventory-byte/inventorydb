"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import type { BookingFo, Location } from "./booking-roster";
import FoPicker from "./FoPicker";
import s from "./tracker.module.css";

type Entry = { context: string; fo: BookingFo | undefined };
type Review = { entries: Entry[]; save: () => void; note?: string };

export function useBookingReview() {
  const [review, setReview] = useState<Review>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (review) dialog.current?.showModal();
  }, [review]);
  function ask(data: FormData, entries: Entry[], save: () => void, note?: string) {
    if (review) return;
    setReview({ entries, note, save: () => {
      for (const { fo } of entries) if (fo) data.set(`review:${fo.id}`, fo.label);
      save();
    }});
  }
  const missing = review?.entries.some(e => !e.fo);
  const noEmail = review?.entries.some(e => e.fo && !e.fo.email);
  const modal = review && <dialog ref={dialog} aria-label="Confirm FO details" className={`${s.issuedDialog} ${s.bookingReview}`}
    onCancel={() => setReview(undefined)}>
    <h2>Confirm FO details ({review.entries.length})</h2>
    <p className={s.muted}>Check each FO’s name, city, email and mobile number before booking. {review.note}</p>
    <ol tabIndex={0}>
      {review.entries.map(({ context, fo }, i) => <li key={i}>
        <small>{context}</small><strong>{fo?.label || "FO unavailable — choose again"}</strong>
        {fo && <span>Mobile: {fo.phone?.trim() || "Not provided"}</span>}
      </li>)}
    </ol>
    {noEmail && <p className={s.error}>Email missing. Go back and update Manage people, or confirm booking without email for the marked FOs.</p>}
    <div className={s.row}>
      <button type="button" className={`${s.btn} ${s.ghost}`} onClick={() => setReview(undefined)}>Go back</button>
      <button type="button" disabled={missing} className={s.btn} onClick={e => {
        e.currentTarget.disabled = true;
        setReview(undefined);
        review.save();
      }}>{noEmail ? "Confirm with missing email" : "Confirm and book"}</button>
    </div>
  </dialog>;
  return { ask, modal };
}

export function BookingOfficer({ fos, hubs, suffix = "", required = true, mark, initialHub = "", initialFo }: {
  initialHub?: string; initialFo?: string;
  fos: BookingFo[]; hubs: Location[]; suffix?: string; required?: boolean; mark?: (present: boolean) => void;
}) {
  const [hub, setHub] = useState(initialHub);
  const city = hubs.find(h => h.id === hub)?.city;
  const options = hub ? fos.filter(f => f.city === city) : fos;
  return <>
    <label className={s.field}>Location
      <select name={`hub${suffix}`} required={required} defaultValue={initialHub} onChange={event => setHub(event.target.value)}>
        <option value="">Choose the location</option>
        {hubs.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
      </select>
    </label>
    <label className={s.field}>FO (name as per Aadhaar)
      <FoPicker initial={initialFo} fos={options} name={`fo${suffix}`} required={required} onPick={() => mark?.(true)} onClear={() => mark?.(false)} />
    </label>
  </>;
}

export function SingleBooking({ fos, action, children }: { fos: BookingFo[]; action: (data: FormData) => Promise<void>; children: ReactNode }) {
  const [pending, start] = useTransition();
  const { ask, modal } = useBookingReview();
  return <>
    <form className={s.card} method="post" inert={pending} onSubmit={e => {
      e.preventDefault();
      if (pending) return;
      const data = new FormData(e.currentTarget);
      ask(data, [{ context: String(data.get('business') || 'Single booking'), fo: fos.find(f => f.id === data.get('fo')) }],
        () => start(async () => { await action(data); }));
    }}>
      {children}
      <div className={s.row}><button className={s.btn} disabled={pending}>{pending ? 'Booking…' : 'Book items'}</button></div>
    </form>
    {modal}
  </>;
}
