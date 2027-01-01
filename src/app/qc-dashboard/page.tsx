import { Albert_Sans } from "next/font/google";
import { requireRole } from "@/lib/authz";
import { readQcSheet } from "@/lib/qc-sheet";
import { istDate } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { one } from "@/lib/labels";
import QcPage from "./QcPage";
import qc from "./qc.module.css";

const font = Albert_Sans({ subsets: ["latin"], variable: "--font-qc" });

/**
 * QC DASHBOARD (user 2026-12-23, layout = the approved sample): every QC check from the QC team's Google Sheet
 * (copied into the database, refreshed every minute: lib/qc-sheet.ts). Admin and QC logins only.
 * Two parts: 1 Dashboard, 2 QC Record (`?view=entries`).
 */
export default async function QcDashboardPage({ searchParams }: PageProps<"/qc-dashboard">) {
  const user = await requireRole("admin", "qc");
  const data = await readQcSheet();
  const now = new Date();
  const today = istDate(now);
  const view = one((await searchParams).view) === "entries" ? "entries" : "dashboard";
  return (
    <div className={`${styles.root} ${qc.report} ${font.variable}`}>
      <main className={`${styles.wrap} ${qc.wide}`}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <QcPage data={data} today={today} now={now.getTime()} view={view} userName={user.name?.trim() || ""} />
      </main>
    </div>
  );
}
