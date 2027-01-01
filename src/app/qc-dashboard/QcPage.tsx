"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import type { QcSheetData } from "@/lib/qc-sheet";
import QcDashboard from "./QcDashboard";
import QcEntries from "./QcEntries";
import { Icon, type IconName } from "../dashboard/icons";
import s from "./qc.module.css";

export type QcView = "dashboard" | "entries";

const JUMPS: { id: string; label: string; icon: IconName }[] = [
  { id: "qc-cities", label: "Cities", icon: "pin" },
  { id: "qc-operators", label: "Operators", icon: "users" },
  { id: "qc-reasons", label: "Fail reasons", icon: "alert" },
  { id: "qc-progress", label: "Progress", icon: "activity" },
];

/** QC dashboard page, in two parts (user 2026-12-23): 1 Dashboard, 2 QC Record. */
export default function QcPage({ data, today, now, view: initial, userName }: { data: QcSheetData; today: string; now: number; view: QcView; userName: string }) {
  const router = useRouter();
  const path = usePathname();
  const [view, setView] = useState<QcView>(initial);
  const [loading, startLoading] = useTransition();

  // New checks in the sheet show within about a minute.
  useEffect(() => {
    const t = setInterval(() => router.refresh(), 60_000);
    return () => clearInterval(t);
  }, [router]);

  const pick = (v: QcView) => {
    setView(v);
    // Keep the part in the address, so a refresh or a shared link opens the same part.
    window.history.replaceState(null, "", v === "entries" ? `${path}?view=entries` : path);
  };

  const jump = (id: string) =>
    document.getElementById(id)?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });

  return (
    <div className={s.shell}>
      <header className={s.pageHead}>
        <span className={s.welcome}>{userName ? `Welcome, ${userName}` : "Welcome"}</span>
        <div className={s.titleRow}>
          <h1>QC Dashboard</h1>
          <time dateTime={today}>
            <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <rect x="3" y="5" width="18" height="16" rx="3" />
              <path d="M7 3v4m10-4v4M3 10h18M8 15h2m4 0h2" />
            </svg>
            {new Date(`${today}T00:00:00+05:30`).toLocaleDateString("en-IN", {
              timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric",
            })}
          </time>
        </div>
        <p className={s.muted}>Every check from the Quality Check Tracker sheet, updated every minute.</p>
        {data.error && <p className={s.warnNote} role="status">Could not read the sheet just now, so this is the last copy: {data.error}</p>}
      </header>

      <aside className={s.side}>
        <div className={s.parts} role="tablist" aria-label="QC dashboard parts">
          <button type="button" role="tab" aria-selected={view === "dashboard"} className={view === "dashboard" ? s.partOn : s.part} onClick={() => pick("dashboard")}>
            <Icon name="chart" size={18} />
            Dashboard
          </button>
          <button type="button" role="tab" aria-selected={view === "entries"} className={view === "entries" ? s.partOn : s.part} onClick={() => pick("entries")}>
            <Icon name="list" size={18} />
            QC Record
          </button>
        </div>
        {view === "dashboard" && (
          <nav className={s.jumps} aria-label="On this page">
            <p>On this page</p>
            {JUMPS.map((j) => (
              <button key={j.id} type="button" className={s.jump} onClick={() => jump(j.id)}>
                <Icon name={j.icon} size={17} />
                {j.label}
              </button>
            ))}
          </nav>
        )}
        <div className={s.sync}>
          <span>
            <b>Tracker sheet</b>
            {data.syncedAt
              ? `Updated ${new Date(data.syncedAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}`
              : "Not updated yet"}
          </span>
          <button type="button" className={s.chip} disabled={loading} onClick={() => startLoading(() => router.refresh())}>
            <Icon name="refresh" size={14} />
            {loading ? "Reloading" : "Reload"}
          </button>
        </div>
      </aside>

      {view === "dashboard" ? <QcDashboard data={data} today={today} now={now} /> : <QcEntries data={data} today={today} />}
    </div>
  );
}
