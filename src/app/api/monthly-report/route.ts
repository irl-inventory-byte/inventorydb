import { VIEW_ROLES, storeForAll } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { buildMonthlyReport, loadMonthlyFacts, pickFilter } from "@/lib/monthly-report";
import type { HardwareUpdate, QcCheck } from "@/lib/schema";
import { buildXlsxAsync } from "@/lib/xlsx";

/**
 * Download the report as an Excel file:
 *   GET /api/monthly-report?from=2026-10-01&to=2026-10-24&person=P-12&city=Bhopal&type=sd_card
 * Person, city and type are optional. Every item type the login can see. Sheets: Summary, Movements,
 * By person, By hub now, All items, and (rigs) QC & hardware.
 */
// Big report files are built one at a time: each holds its rows, XML and compressed copy in memory, and
// two at once would also take turns on the same server thread that answers every other page.
let exportQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = exportQueue.then(work, work);
  exportQueue = run.catch(() => undefined);
  return run;
}

export async function GET(request: Request) {
  const me = await requireRole(...VIEW_ROLES);
  const q = new URL(request.url).searchParams;
  // The Dashboard form's names (rfrom, rto, …) win; plain names (from, to, …) also work.
  const filter = pickFilter((k) => q.get(`r${k}`) ?? q.get(k) ?? undefined, new Date());
  const store = storeForAll(me.role);
  const [items, hubs, people, qcChecks, hardwareUpdates] = await Promise.all([
    store.list("items"),
    store.list("hubs"),
    store.list("people"),
    store.list("qc_checks").catch(() => [] as QcCheck[]),
    store.list("hardware_updates").catch(() => [] as HardwareUpdate[]),
  ]);
  const file = await oneAtATime(async () => {
    // Movement rows are capped (MOVEMENTS_SHEET_MAX): a month at 5 lakh events a day can't fit in one file.
    const facts = await loadMonthlyFacts(store, filter, hubs, true);
    const report = buildMonthlyReport({ filter, items, facts, hubs, people, qcChecks, hardwareUpdates });
    // Built a slice at a time with compression off the main thread, so other pages keep loading meanwhile.
    return buildXlsxAsync(report.sheets);
  });
  const name = `Inventory-report-${filter.from}-to-${filter.to}.xlsx`;
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
}