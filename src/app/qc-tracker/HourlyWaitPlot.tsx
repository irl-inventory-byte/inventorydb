"use client";

import { useState } from "react";
import { durationMinutes, durationSeconds } from "@/lib/duration";
import c from "./hourly-wait.module.css";

export type HourlyPoint = { label: string; value: number | null; detail: string };

const hourOf = (point: HourlyPoint) => Number(point.label.slice(0, 2));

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

export default function HourlyWaitPlot({ points, title }: { points: HourlyPoint[]; title: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const peak = points.reduce((best, p) => (p.value ?? -1) > (best.value ?? -1) ? p : best);
  const active = points.find(p => p.label === selected) ?? peak;
  const { step, count, top } = waitAxis(peak.value ?? 0);
  const first = hourOf(points[0]);
  const span = hourOf(points[points.length - 1]) - first;
  const x = (i: number) => span ? i * 100 / span : 50;
  const y = (minutes: number) => 100 - minutes * 60 / top * 100;
  const solid: string[] = [];
  const dotted: string[] = [];
  let previous: { hour: number; position: string } | undefined;
  for (const point of points) {
    if (point.value === null) continue;
    const hour = hourOf(point);
    const position = `${x(hour - first)},${y(point.value)}`;
    const adjacent = previous && hour === previous.hour + 1;
    if (previous && !adjacent) dotted.push(`M${previous.position} L${position}`);
    solid.push(`${adjacent ? "L" : "M"}${position}`);
    previous = { hour, position };
  }

  return <figure className={c.figure} aria-label={title}>
    <figcaption className={c.readout} aria-live="polite">
      <span>{active === peak ? "Peak wait" : "Average wait"}</span>
      <b>{active.label} IST</b>
      <strong>{active.value === null ? "No recorded time" : durationMinutes(active.value)}</strong>
      <span>{active.detail}</span>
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
        <path d={solid.join(" ")} fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {dotted.length > 0 && <path d={dotted.join(" ")} fill="none" stroke="currentColor" strokeWidth="2.8"
          strokeDasharray="0.1 7" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
      </svg>
      {Array.from({length:span + 1}, (_, i) => {
        // Always label both endpoints. Thin intermediate labels on narrow screens.
        const visible = (maxIntervals: number) => {
          const stride = Math.max(1, Math.ceil(span / maxIntervals));
          return i === 0 || i === span || (i % stride === 0 && span - i >= stride);
        };
        return <span key={i} aria-hidden className={c.hour} style={{left:`${x(i)}%`}}
          data-small={visible(4)} data-medium={visible(8)} data-wide={visible(16)}>
          {String(first + i).padStart(2, "0")}:00
        </span>;
      })}
      {points.map(p => (
        <button type="button" className={c.point} key={p.label}
          aria-label={`${p.label}: ${p.value === null ? "No recorded time" : durationMinutes(p.value)} · ${p.detail}`}
          aria-pressed={p === active}
          style={{left:`${x(hourOf(p) - first)}%`, width:`min(76px, ${100 / Math.max(1,span)}%)`}}
          onFocus={() => setSelected(p.label)} onBlur={() => setSelected(null)}
          onClick={() => setSelected(p.label)} onPointerEnter={() => setSelected(p.label)}
          onKeyDown={e => { if (e.key === "Escape") setSelected(null); }}>
          {p.value !== null && <span style={{top:`${y(p.value)}%`}} />}
        </button>
      ))}
    </div>
    <p className={c.caption}>Arrival hour (IST) · Timed tickets / all arrivals{dotted.length > 0 && " · Dotted lines connect across hours with no recorded wait"}</p>
  </figure>;
}
