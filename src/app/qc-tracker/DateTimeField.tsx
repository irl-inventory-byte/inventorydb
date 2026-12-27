"use client";

import { useContext, useState } from "react";
import { istDay } from "@/lib/time";
import { BookingNow } from "./BookingClock";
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
  required,
}: {
  name: string;
  label: string;
  /** "YYYY-MM-DDTHH:mm" or "" */
  initial: string;
  required?: boolean;
}) {
  const [date, setDate] = useState(initial.slice(0, 10));
  const [time, setTime] = useState(initial.slice(11, 16));
  const now = useContext(BookingNow);
  if (now === null) throw new Error("DateTimeField requires BookingClock");
  const today = istDay(now);
  const originalDate = initial.slice(0, 10);
  const missingDate = !!time && !date;
  const full = date && TIME.test(time) ? `${date}T${time}` : "";
  // Keeping the time a booking already had is fine, even if it has passed.
  const past = !!full && full !== initial && Date.parse(`${full}:00+05:30`) <= now;

  return (
    <div className={s.field}>
      {label}
      <div style={{ display: "flex", gap: 6 }}>
        <input
          type="date"
          aria-label={`${label}: date`}
          min={originalDate && originalDate < today ? originalDate : today}
          value={date}
          required={required || !!time}
          aria-invalid={missingDate}
          onChange={(e) => setDate(e.target.value)}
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
          onChange={(e) => setTime(tidy(e.target.value))}
          style={{ width: 80, flex: "0 0 auto" }}
        />
      </div>
      <input type="hidden" name={name} value={full} />
      {missingDate && (
        <span role="alert" style={{ color: "var(--error-text)", fontWeight: 600 }}>
          Choose a date for this time{required ? "." : " or clear the time."}
        </span>
      )}
      {past && <span style={{ color: "var(--error-text)", fontWeight: 600 }}>Time must be later than now</span>}
    </div>
  );
}

