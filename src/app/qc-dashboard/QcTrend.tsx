"use client";

import { useId, useMemo, useState } from "react";
import type { QcCheck } from "@/lib/qc-sheet";
import { trendData, type last24Hours } from "./trend-data";
import s from "./trend.module.css";

const series = ["pass", "fail"] as const;
export default function QcTrend({ rows, rolling, todayHour }: {
  rows: QcCheck[];
  rolling: ReturnType<typeof last24Hours> | null;
  todayHour?: number;
}) {
  const today = todayHour !== undefined;
  const { points, unit, missing } = useMemo(() => rolling ?? trendData(rows, today), [rows, rolling, today]);
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [focus, setFocus] = useState<number | null>(null);
  const n = points.length;
  // Keep the entire IST day on the axis without projecting zero checks into the future.
  const last = todayHour ?? n - 1;
  const plotted = points.slice(0, last + 1);
  const active = focus === null ? -1 : Math.min(n - 1, focus);
  const current = points[active];
  const periodLabel = rolling?.points[Math.max(0, active)]?.detail ?? (current ?? points[0])?.label;
  const selected = current ?? points[0];
  const upcoming = active > last;
  function pointAt(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.round(((event.clientX - rect.left) * (n - 1)) / rect.width);
    setFocus(Math.max(0, Math.min(n - 1, index)));
  }
  const peak = Math.max(1, ...plotted.map((p) => Math.max(p.pass, p.fail)));
  const step = Math.ceil(peak / 4);
  const x = (i: number) => (n === 1 ? 300 : (i * 600) / (n - 1));
  const y = (v: number) => 180 - (45 * v) / step;
  function path(key: (typeof series)[number]) {
    return plotted
      .map((p, i) => {
        if (!i) return `M0 ${y(p[key])}`;
        const mid = (x(i - 1) + x(i)) / 2;
        return `C${mid} ${y(points[i - 1][key])},${mid} ${y(p[key])},${x(i)} ${y(p[key])}`;
      })
      .join(" ");
  }
  return (
    <div className={s.chart}>
      <div className={s.heading}>
        <h2>QC volume</h2>
        {!!n && <span className={s.unit}>{today ? "Today · 00:00–23:59 IST" : unit}</span>}
      </div>
      {!n ? (
        <p className={s.empty}>
          {rows.length
            ? "No entry times available for these checks."
            : "No checks for these filters."}
        </p>
      ) : (
        <>
          <div
            className={s.plot}
            onPointerLeave={(e) => { if (e.pointerType !== "touch") setFocus(null); }}
            onPointerMove={pointAt}
            onPointerDown={(e) => { e.currentTarget.focus({preventScroll: true}); pointAt(e); }}
            tabIndex={0}
            role="slider"
            aria-label={today ? "Hourly QC volume today, IST" : rolling ? "Hourly QC volume for the last 24 hours, IST" : "QC volume by period"}
            aria-valuemin={1}
            aria-valuemax={n}
            aria-valuenow={(current ? active : 0) + 1}
            aria-valuetext={upcoming ? `${periodLabel}: upcoming` : `${periodLabel}: ${selected.pass} passed, ${selected.fail} failed`}
            onFocus={() => setFocus(0)}
            onBlur={() => setFocus(null)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                setFocus(
                  Math.max(
                    0,
                    Math.min(n - 1, active + (e.key === "ArrowRight" ? 1 : -1)),
                  ),
                );
              }
            }}
          >
            {[0, 1, 2, 3, 4].map((v) => (
              <div className={s.grid} key={v} style={{ bottom: `${v * 25}%` }}>
                <span>{v * step}</span>
              </div>
            ))}
            <svg
              viewBox="0 0 600 180"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {series.map((key) => (
                <g key={key} className={s[key]}>
                  <defs>
                    <linearGradient id={id + key} x1="0" y1="0" x2="0" y2="1">
                      <stop stopColor="currentColor" stopOpacity=".5" />
                      <stop
                        offset="1"
                        stopColor="currentColor"
                        stopOpacity=".035"
                      />
                    </linearGradient>
                  </defs>
                  {today && last === 0 ? (
                    <circle cx={0} cy={y(points[0][key])} r={4} fill="currentColor" />
                  ) : n > 1 ? (
                    <>
                      <path
                        d={`${path(key)} L${x(last)} 180 H0 Z`}
                        fill={`url(#${id + key})`}
                      />
                      <path
                        d={path(key)}
                        stroke="currentColor"
                        vectorEffect="non-scaling-stroke"
                        strokeWidth="2.3"
                        fill="none"
                      />
                    </>
                  ) : (
                    <rect
                      x={key === "pass" ? 230 : 310}
                      width="60"
                      y={y(points[0][key])}
                      height={180 - y(points[0][key])}
                      rx="5"
                      fill="currentColor"
                    />
                  )}
                </g>
              ))}
            </svg>
            {points.map((p, i) =>
              i === 0 ||
              i === n - 1 ||
              (i % Math.ceil((n - 1) / 4) === 0 && n - 1 - i >= (n - 1) / 6) ? (
                <span
                  className={s.tick}
                  key={i}
                  style={{
                    left: `${x(i) / 6}%`,
                    transform:
                      n === 1
                        ? "translateX(-50%)"
                        : i === 0
                          ? "none"
                          : i === n - 1
                            ? "translateX(-100%)"
                            : "translateX(-50%)",
                  }}
                >
                  {p.label}
                </span>
              ) : null,
            )}
            {current && (
              <>
                <div
                  className={s.guide}
                  style={{ left: `${x(active) / 6}%` }}
                />
                <div
                  className={s.tooltip}
                  style={{
                    left: `clamp(0px, calc(${x(active) / 6}% - 72px), 100% - 144px)`,
                  }}
                >
                  {periodLabel}
                  <br />
                  {upcoming ? "Upcoming" : `${current.pass} pass · ${current.fail} fail`}
                </div>
              </>
            )}
          </div>
          <div className={s.key}>
            <span className={s.pass} />
            Pass
            <span className={s.fail} />
            Fail
          </div>
          {rolling && !rows.length && <small>No timed checks in the last 24 hours.</small>}
          {today && !rows.length && <small>No checks yet today for these filters.</small>}
          {missing > 0 && (
            <small>
              {missing} {missing === 1 ? "check" : "checks"} without a matching entry time excluded{rolling ? " across the dates shown" : ""}.
            </small>
          )}
        </>
      )}
    </div>
  );
}
