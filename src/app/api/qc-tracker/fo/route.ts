import { validAnalyticsFilters } from "@/app/qc-tracker/analytics-period";
import { FO_STATUS, foReport } from "@/app/qc-tracker/fo-report";
import { requireRole } from "@/lib/authz";
import { durationMinutes } from "@/lib/duration";
import { currentAllocations } from "@/lib/qc-cycle";
import {
  businessOf, imPreparesFor, LATE_FO_GRACE_MIN, minutesBetween,
  QC_TRACKER_ROLES, stageLabel, stageOf,
} from "@/lib/qc-tracker";
import { getStore } from "@/lib/store";
import { buildXlsxAsync } from "@/lib/xlsx";

const validTime = (v: string) => !v || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const stamp = (v: string) => v ? { date: new Date(v) } : "";

export async function GET(request: Request) {
  const user = await requireRole(...QC_TRACKER_ROLES);
  const now = Date.now();
  const params = new URL(request.url).searchParams;
  const get = (key: string) => params.get(key) ?? "";
  const from = get("from"), to = get("to"), hub = get("hub"), ops = get("ops");
  const q = get("q"), status = get("status"), tfrom = get("tfrom"), tto = get("tto");
  const selection = FO_STATUS.find(([key]) => key === status);
  if (!selection || !validAnalyticsFilters({ from, to, hub, ops, fo: q }) ||
      !validTime(tfrom) || !validTime(tto)) {
    return new Response("Check the FO reporting dates and filters.", { status: 400 });
  }

  try {
    const store = getStore();
    const [rows, hubs, checks] = await Promise.all([
      store.list("qc_tracker"), store.list("hubs"), store.list("qc_checks"),
    ]);
    const names = new Map(hubs.map(h => [h.hub_id, h.name]));
    const byIm = imPreparesFor(hubs);
    const admin = user.role === "admin";
    const { shown, shownFos, result, needsReason, attendance, inRange,
      reported, missed, punctual, grace, late, noReason } = foReport(
      currentAllocations(rows, checks, now), { from, to, hub, ops, q, status, tfrom, tto }, now,
    );
    const file = await buildXlsxAsync([
      {
        name: "FO visits",
        header: ["Booking", "FO name", "Business", "Ops in-charge", "Location",
          "Scheduled (IST)", "Reported (IST)", "Arrival", "Delay", "Ticket status",
          "FO clear out (IST)", "Reason", ...(admin ? ["Reason added by", "Reason added (IST)"] : [])],
        rows: shown.map(b => {
          const r = result(b);
          const arrival = r === "punctual" ? "On time" : r === "grace" ? "Late · Within grace"
            : r === "late" ? "Late" : b.leave_at ? "On leave" : "Not reported";
          const delay = r === "grace" || r === "late"
            ? durationMinutes(minutesBetween(b.report_at, b.reported_at)) : "";
          const stage = stageOf(b, now);
          const ticket = stage === "waiting"
            ? `FO waiting ${durationMinutes(Math.max(0, now - Date.parse(b.reported_at)) / 60000)}`
            : stageLabel(stage, byIm(b));
          const reason = needsReason(b) ? b.late_comment || "Reason missing" : "";
          const audit = admin && reason && b.late_comment ? [b.late_comment_by, stamp(b.late_comment_at)] : [];
          return [b.booking_id, b.fo_name, businessOf(b), b.created_by_name, names.get(b.hub) ?? b.hub,
            stamp(b.report_at), stamp(b.reported_at), arrival, delay, ticket, stamp(b.exit_at), reason, ...audit];
        }),
      },
      {
        name: "Summary", header: ["FO analytics", "Value"],
        rows: [
          ["From date (IST)", from], ["To date (IST)", to],
          ["Reporting from (IST)", tfrom || "00:00"], ["Reporting to (IST)", tto || "23:59"],
          ["FO search", q || "All"], ["Ops in-charge", ops || "All"], ["Location", names.get(hub) ?? (hub || "All")],
          ["Selected status", selection[1]], ["Matching unique FOs", shownFos], ["Matching visits", shown.length],
          ["Dashboard totals", "All statuses"], ["Total unique FOs", attendance.total],
          ["FOs reported", attendance.reported], ["FOs not reported", attendance.total - attendance.reported],
          ["FOs with multiple visits", attendance.repeated], ["Total visits", inRange.length],
          ["Reported visits", reported], ["Not reported visits", missed], ["On time or early", punctual],
          [`Late by up to ${LATE_FO_GRACE_MIN} min`, grace], [`Late by over ${LATE_FO_GRACE_MIN} min`, late],
          ["Reason missing", noReason], ["FO clear out", inRange.filter(b => b.exit_at).length],
        ],
      },
    ]);
    console.info(JSON.stringify({ event: "fo_analytics_download", ms: Date.now() - now, bytes: file.length }));
    return new Response(new Uint8Array(file), { headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="FO-Analytics-${from}-to-${to}.xlsx"`,
      "Cache-Control": "private, no-store",
    } });
  } catch {
    console.error(JSON.stringify({ event: "fo_analytics_download_failed", ms: Date.now() - now }));
    return new Response("Could not generate the FO analytics workbook. Please retry.", { status: 500 });
  }
}
