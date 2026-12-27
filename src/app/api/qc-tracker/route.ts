import { currentTicket, autoCancelled } from "@/lib/qc-cycle";
import { requireRole } from "@/lib/authz";
import { QC_TRACKER_ROLES, RECORD_TEXT_FILTERS, buildTrackerXlsx, filterBookings } from "@/lib/qc-tracker";
import { getStore } from "@/lib/store";
import { istDate } from "@/lib/time";

/** QC checker tracker → Excel of the bookings shown on Records (same filters). */
export async function GET(request: Request) {
  await requireRole(...QC_TRACKER_ROLES);
  const p = new URL(request.url).searchParams;
  const date = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
  const from = date(p.get("from"));
  const to = date(p.get("to"));
  const store = getStore();
  const [rows, hubs] = await Promise.all([store.list("qc_tracker"), store.list("hubs")]);
  const archive = p.get("archive");
  const now = Date.now();
  const tickets = rows.map(row => currentTicket(row, now)).filter(row => !archive || (archive === "auto") === autoCancelled(row));
  const shown = filterBookings(tickets, { from, to, hub: p.get("hub") ?? "", q: (p.get("q") ?? "").slice(0, 100),
    ...Object.fromEntries(RECORD_TEXT_FILTERS.map((k) => [k, (p.get(k) ?? "").slice(0, 100)])),
  });
  const label = `Reporting ${from || "start"} to ${to || "today"}`;
  const file = buildTrackerXlsx(shown, hubs, label);
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="QC-checker-tracker-${istDate(new Date())}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
