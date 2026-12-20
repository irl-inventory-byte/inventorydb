"use client";

import { useState } from "react";
import s from "./tracker.module.css";

const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** "17:35" from what was typed: digits only get a ":" after the hour ("1735" → "17:35"). */
function tidy(v: string) {
  const d = v.replace(/[^0-9]/g, "").slice(0, 4);
  return d.length > 2 ? `${d.slice(0, 2)}:${d.slice(2)}` : d;
}

/**
 * A date box plus a time typed in digits as HH:mm (24-hour), sent as one hidden "YYYY-MM-DDTHH:mm" field
 * (IST), which the server reads the same way as before. Warns at once when the time is not later than now;
 * the server checks again on save.
 */
export default function DateTimeField({
  name,
  label,
  initial,
  today,
  required,
}: {
  name: string;
  label: string;
  /** "YYYY-MM-DDTHH:mm" or "" */
  initial: string;
  /** today's IST date, the earliest date that can be picked */
  today: string;
  required?: boolean;
}) {
  const [date, setDate] = useState(initial.slice(0, 10));
  const [time, setTime] = useState(initial.slice(11, 16));
  const [past, setPast] = useState(false);
  const full = date && TIME.test(time) ? `${date}T${time}` : "";

  const check = (d: string, t: string) => {
    const v = d && TIME.test(t) ? `${d}T${t}` : "";
    // Keeping the time a booking already had is fine, even if it has passed.
    setPast(!!v && v !== initial && Date.parse(`${v}:00+05:30`) <= Date.now());
  };

  return (
    <div className={s.field}>
      {label}
      <div style={{ display: "flex", gap: 6 }}>
        <input
          type="date"
          aria-label={`${label}: date`}
          min={initial && initial.slice(0, 10) < today ? initial.slice(0, 10) : today}
          value={date}
          required={required}
          onChange={(e) => { setDate(e.target.value); check(e.target.value, time); }}
          style={{ flex: "1 1 auto" }}
        />
        <input
          type="text"
          aria-label={`${label}: time (HH:mm)`}
          inputMode="numeric"
          placeholder="HH:mm"
          maxLength={5}
          pattern="([01][0-9]|2[0-3]):[0-5][0-9]"
          title="Time in 24-hour HH:mm, e.g. 09:30 or 17:35"
          value={time}
          required={required || !!date}
          onChange={(e) => { const t = tidy(e.target.value); setTime(t); check(date, t); }}
          style={{ width: 80, flex: "0 0 auto" }}
        />
      </div>
      <input type="hidden" name={name} value={full} />
      {past && <span style={{ color: "var(--error-text)", fontWeight: 600 }}>Time must be later than now</span>}
    </div>
  );
}

