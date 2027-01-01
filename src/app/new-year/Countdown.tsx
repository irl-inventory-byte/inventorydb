"use client";

import { useEffect, useState } from "react";
import Fireworks from "./Fireworks";
import MidnightClock from "./MidnightClock";
import css from "./new-year.module.css";

const switchAt = Date.parse("2026-12-31T08:00:00+05:30");
const midnight = Date.parse("2027-01-01T00:00:00+05:30");
const units = ["Days", "Hours", "Minutes", "Seconds"];
const secondsLeft = (time: number) => Math.max(0, Math.ceil((midnight - time) / 1000));

export default function Countdown({ initialTime, grouped = false }: { initialTime: number; grouped?: boolean }) {
  const [seconds, setSeconds] = useState(() => secondsLeft(initialTime));
  const gala = seconds <= secondsLeft(switchAt);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function sync() {
      clearTimeout(timer);
      if (document.hidden) return;
      // Recalculate from the deadline after a suspended tab or a late tick.
      const now = Date.now();
      const remaining = secondsLeft(now);
      setSeconds(remaining);
      // The normal dashboard needs no per-second updates before the switch.
      if (now < switchAt) {
        timer = setTimeout(sync, Math.min(switchAt - now, 86_400_000));
      } else if (!grouped && remaining) timer = setTimeout(sync, 1000 - now % 1000);
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [grouped]);

  if (!gala) return null;
  if (grouped) return <span hidden className={css.gala} />;

  const values = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24,
    Math.floor(seconds / 60) % 60, seconds % 60];
  return (
    <section className={`${css.midnight} ${css.gala}`}
      data-finale={seconds <= 15} data-celebrate={seconds === 0} aria-label="New Year 2027">
      <Fireworks />
      <MidnightClock seconds={seconds} />
      <div className={css.display}>
        <div className={css.year} role="status">
          <span>{seconds ? "Countdown to" : "Happy New Year!"}</span>
          <strong>2027</strong>
        </div>
        {seconds > 0 && (
          <div className={css.clock} role="timer" aria-label="Time until 1 January 2027 at midnight IST">
            {units.map((unit, i) => (
              <div key={unit} className={css.unit}>
                <b>{String(values[i]).padStart(2, "0")}</b>
                <span>{unit}</span>
              </div>
            ))}
            <small>1 January · Midnight IST</small>
          </div>
        )}
      </div>
      <div className={css.show} aria-hidden="true">
        {[css.leftMint, css.rightIce, css.leftBlue, css.rightMint].map(position => (
          <svg key={position} className={position} viewBox="-100 -100 200 200">
            <use href="#ny-burst" />
          </svg>
        ))}
      </div>
    </section>
  );
}
