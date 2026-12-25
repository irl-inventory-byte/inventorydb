"use client";

import { useEffect, useRef, useState } from "react";
import t from "./trip.module.css";

/** Now in IST as "2026-12-21T14:05". */
const nowIst = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 16);

/**
 * Date + time inputs that only take a moment later than now (user 2026-12-21). With `afterDate`/`afterTime`
 * (the going trip's fields), the moment must also be later than that. Past days are greyed out in the
 * calendar; a past time on the chosen day is refused with a message before the form is sent.
 */
export default function WhenInputs(props: {
  dateName: string;
  timeName: string;
  dateLabel: string;
  timeLabel: string;
  required?: boolean;
  defaultDate: string;
  defaultTime?: string;
  afterDate?: string;
  afterTime?: string;
}) {
  const dateRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const [minDay, setMinDay] = useState(props.defaultDate);

  useEffect(() => {
    const date = dateRef.current;
    const time = timeRef.current;
    const form = date?.form;
    if (!date || !time || !form) return;
    const other = (n?: string) => (n ? (form.elements.namedItem(n) as HTMLInputElement | null) : null);
    const check = () => {
      let min = nowIst();
      const ad = other(props.afterDate)?.value;
      if (ad) {
        const after = `${ad}T${other(props.afterTime)?.value || "00:00"}`;
        if (after > min) min = after;
      }
      setMinDay(min.slice(0, 10));
      const pastDay = !!date.value && date.value < min.slice(0, 10);
      const pastTime = !pastDay && !!date.value && !!time.value && `${date.value}T${time.value}` <= min;
      date.setCustomValidity(pastDay ? "Pick today or a later date." : "");
      time.setCustomValidity(pastTime ? (min === nowIst() ? "Pick a time later than now." : "The return must be after the going trip leaves.") : "");
    };
    check();
    form.addEventListener("input", check);
    form.addEventListener("change", check);
    const tick = setInterval(check, 30_000);
    return () => {
      form.removeEventListener("input", check);
      form.removeEventListener("change", check);
      clearInterval(tick);
    };
  }, [props.afterDate, props.afterTime]);

  return (
    <>
      <label className={t.label}>
        {props.dateLabel}
        <input ref={dateRef} className={t.input} type="date" name={props.dateName} required={props.required} defaultValue={props.defaultDate} min={minDay} />
      </label>
      <label className={t.label}>
        {props.timeLabel}
        <input ref={timeRef} className={t.input} type="time" name={props.timeName} defaultValue={props.defaultTime} required={props.required} />
      </label>
    </>
  );
}
