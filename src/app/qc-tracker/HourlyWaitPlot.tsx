"use client";

import { useId, useState, type ReactNode } from "react";
import { durationMinutes, durationSeconds } from "@/lib/duration";
import c from "./hourly-wait.module.css";

export type HourlyPoint = { label: string; value: number | null; detail: string };

const hourOf = (point: HourlyPoint) => Number(point.label.slice(0, 2));
const hours = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);
const x = (hour: number) => hour * 100 / (hours.length - 1);

export function HourAxis({ active }: { active?: string }) {
  return hours.map((label, hour) => {
    // Keep a tick for every hour, and reserve room for 23:00 on narrow screens.
    const visible = (stride: number) => hour === 23 || (hour % stride === 0 && hour <= 20);
    return <span key={label} className={c.hour} style={{left:`${x(hour)}%`}} aria-hidden
      data-active={label === active} data-hour={hour}
      data-small={visible(6)} data-medium={visible(3)} data-wide={visible(2)}>
      <span>{label}</span>
    </span>;
  });
}

// Choose whole time intervals for the axis, without rounding the averages.
function waitAxis(maxMinutes: number) {
  const seconds = maxMinutes * 60;
  const intervals = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 900, 1200, 1800, 3600];
  const step = intervals.find(n => n * 5 >= seconds) ?? Math.ceil(seconds / (5 * 3600)) * 3600;
  const count = Math.max(3, Math.ceil(seconds / step));
  return { step, count, top: step * count };
}

function tick(seconds: number) {
  if (seconds && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds && seconds % 60 === 0) return `${seconds / 60}m`;
  return durationSeconds(seconds);
}

export default function HourlyWaitPlot({ points, title, children }: {
  points: HourlyPoint[]; title: string; children: ReactNode;
}) {
  const gradient = useId();
  const [selected, setSelected] = useState<string | null>(null);
  const peak = points.reduce((best, p) => (p.value ?? -1) > (best.value ?? -1) ? p : best);
  const active = points.find(p => p.label === selected) ?? peak;
  const { step, count, top } = waitAxis(peak.value ?? 0);
  const y = (minutes: number) => 100 - minutes * 60 / top * 100;
  const solid: string[] = [];
  const dotted: string[] = [];
  const areas: string[] = [];
  let previous: { hour: number; position: string; x: number } | undefined;
  for (const point of points) {
    if (point.value === null) continue;
    const hour = hourOf(point);
    const left = x(hour);
    const position = `${left},${y(point.value)}`;
    const adjacent = previous && hour === previous.hour + 1;
    if (previous && !adjacent) dotted.push(`M${previous.position} L${position}`);
    // Only shade intervals with measured waits at both ends. Never fill across a gap.
    if (previous && adjacent) areas.push(`M${previous.x},100 L${previous.position} L${position} L${left},100 Z`);
    solid.push(`${adjacent ? "L" : "M"}${position}`);
    previous = { hour, position, x: left };
  }

  return <figure className={c.figure} aria-label={title}>
    <figcaption className={c.header}>
      {children}
      <div className={c.readout} aria-live="polite" aria-atomic="true">
        <div>
          <span>{active === peak ? "Peak wait" : "Average wait"}</span>
          <strong>{active.value === null ? "Not timed" : durationMinutes(active.value)}</strong>
        </div>
        <div>
          <b>{active.label} IST</b>
          <span>{active.detail}</span>
        </div>
      </div>
    </figcaption>
    <div className={c.plot} onPointerLeave={e => {
      if (e.pointerType === "mouse" && !e.currentTarget.contains(document.activeElement)) setSelected(null);
    }}>
      {Array.from({length:count + 1}, (_, i) => (
        <div className={c.guide} style={{bottom:`${100 * i / count}%`}} key={i} aria-hidden>
          <span>{tick(i * step)}</span>
        </div>
      ))}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
        {areas.length > 0 && <>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="100" gradientUnits="userSpaceOnUse">
              <stop stopColor="currentColor" stopOpacity=".32" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".025" />
            </linearGradient>
          </defs>
          <path d={areas.join(" ")} fill={`url(#${gradient})`} />
        </>}
        <path d={solid.join(" ")} fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {dotted.length > 0 && <path d={dotted.join(" ")} fill="none" stroke="currentColor" strokeWidth="2.8"
          strokeDasharray="0.1 7" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
      </svg>
      <HourAxis active={active.label} />
      {points.map((p, i) => {
        const left = x(hourOf(p));
        const value = p.value === null ? "No recorded time" : durationMinutes(p.value);
        // Keep the label off steep segments, and below a valley if there's room.
        const height = (p.value ?? 0) * 60 / top;
        const higher = (neighbor?: HourlyPoint) => (neighbor?.value ?? 0) * 60 / top > height + .2;
        const riseLeft = higher(points[i - 1]);
        const riseRight = higher(points[i + 1]);
        const below = height > .26 && (points[i - 1]?.value ?? -1) > (p.value ?? 0)
          && (points[i + 1]?.value ?? -1) > (p.value ?? 0);
        const align = left < 12 ? "start" : left > 88 ? "end"
          : below || riseLeft === riseRight ? "center" : riseLeft ? "start" : "end";
        return <button type="button" className={c.point} key={p.label}
          aria-label={`${p.label}: ${value} · ${p.detail}`}
          aria-pressed={p === active}
          style={{left:`${left}%`, width:`${x(1)}%`}}
          onFocus={() => setSelected(p.label)} onBlur={() => setSelected(null)}
          onClick={() => setSelected(p.label)} onPointerEnter={() => setSelected(p.label)}
          onKeyDown={e => { if (e.key === "Escape") setSelected(null); }}>
          {p.value !== null && <>
            <span className={c.dot} style={{top:`${y(p.value)}%`}} />
            <span aria-hidden className={c.value} style={{top:`${y(p.value)}%`}}
              data-align={align} data-below={below}>{value}</span>
          </>}
        </button>;
      })}
    </div>
    {dotted.length > 0 && <p className={c.caption}>Dotted lines connect across hours with no recorded wait.</p>}
  </figure>;
}
