import { requireRole } from "@/lib/authz";
import { readQcSheet } from "@/lib/qc-sheet";
import { istDate } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { one } from "@/lib/labels";
import QcPage from "./QcPage";
import qc from "./qc.module.css";
import type { CSSProperties } from "react";

/** Report colours, like the Travel Desk report (user 2026-12-23). Inline so they beat light/dark mode. */
const REPORT_VARS = {
  colorScheme: "light",
  "--page": "#e9eef8",
  "--surface-1": "#ffffff",
  "--text-primary": "#111827",
  "--text-secondary": "#4b5563",
  "--text-muted": "#6b7280",
  "--grid": "#e6e9f0",
  "--border": "#e6e9f0",
  "--good": "#0f7b4e",
  "--critical": "#b42318",
  "--series-4": "#b45309",
} as CSSProperties;

/**
 * QC DASHBOARD (user 2026-12-23, layout = the approved sample): every QC check from the QC team's Google Sheet
 * (copied into the database, refreshed every minute: lib/qc-sheet.ts). Admin and QC logins only.
 * Two parts: 1 Dashboard, 2 QC Record (`?view=entries`).
 */
export default async function QcDashboardPage({ searchParams }: PageProps<"/qc-dashboard">) {
  await requireRole("admin", "qc");
  const data = await readQcSheet();
  const today = istDate(new Date());
  const view = one((await searchParams).view) === "entries" ? "entries" : "dashboard";
  return (
    <div className={`${styles.root} ${qc.report}`} style={REPORT_VARS}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <QcPage data={data} today={today} view={view} />
      </main>
    </div>
  );
}
