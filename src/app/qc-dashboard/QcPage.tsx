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
export default function QcPage({ data, today, view: initial }: { data: QcSheetData; today: string; view: QcView }) {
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
        <h1>QC dashboard</h1>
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

      {view === "dashboard" ? <QcDashboard data={data} today={today} /> : <QcEntries data={data} today={today} />}
    </div>
  );
}
