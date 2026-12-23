"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { QcSheetData } from "@/lib/qc-sheet";
import QcDashboard from "./QcDashboard";
import QcEntries from "./QcEntries";
import { Icon } from "../dashboard/icons";
import s from "./qc.module.css";

export type QcView = "dashboard" | "entries";

/** QC dashboard page, in two parts (user 2026-12-23): 1 Dashboard, 2 QC Record. */
export default function QcPage({ data, today, view: initial }: { data: QcSheetData; today: string; view: QcView }) {
  const router = useRouter();
  const path = usePathname();
  const [view, setView] = useState<QcView>(initial);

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

  return (
    <>
      <div>
        <h1>QC dashboard</h1>
        <p className={s.muted}>
          Every QC check from the Quality Check Tracker sheet, updated from the sheet every minute.
          {data.syncedAt &&
            ` Last updated ${new Date(data.syncedAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}.`}
        </p>
        {data.error && <p className={s.warnNote}>Could not read the sheet just now, so this is the last copy: {data.error}</p>}
      </div>

      <div className={s.parts} role="tablist">
        <button type="button" role="tab" aria-selected={view === "dashboard"} className={view === "dashboard" ? s.partOn : s.part} onClick={() => pick("dashboard")}>
          <span className={s.partIcon}><Icon name="chart" size={22} /></span>
          <span>
            <b>Dashboard</b>
            <small>Totals, cities, fail reasons and operators.</small>
          </span>
        </button>
        <button type="button" role="tab" aria-selected={view === "entries"} className={view === "entries" ? s.partOn : s.part} onClick={() => pick("entries")}>
          <span className={s.partIcon}><Icon name="list" size={22} /></span>
          <span>
            <b>QC Record</b>
            <small>Every QC check, with filters and CSV download.</small>
          </span>
        </button>
      </div>

      {view === "dashboard" ? <QcDashboard data={data} today={today} /> : <QcEntries data={data} today={today} />}
    </>
  );
}
