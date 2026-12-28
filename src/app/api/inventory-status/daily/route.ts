import { ITEM_STATUS_ROLES } from '@/lib/access';
import { requireRole } from '@/lib/authz';
import { comparisonWorkbook, dailyFilters, dailyReport, dailyWorkbook } from '@/lib/inventory-daily';

export async function GET(request: Request) {
  const user = await requireRole(...ITEM_STATUS_ROLES);
  try {
    const params = new URL(request.url).searchParams;
    const {dates, report, comparison} = await dailyReport(user, dailyFilters(params), params.get('compare') || '');
    if (!report) return new Response('Snapshot not found', {status:404});
    if (comparison && comparison.from === comparison.to) {
      return new Response('Choose two different saved dates to compare.', {status:400});
    }
    const coverageDates = user.role === 'admin' && !user.viewOnly ? dates : [];
    const workbook = await (comparison ? comparisonWorkbook(comparison, coverageDates) : dailyWorkbook(report));
    const name = comparison ? `Inventory-changes-${comparison.from}-to-${comparison.to}` : `Inventory-${report.day}`;
    return new Response(new Uint8Array(workbook), {headers: {
      'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition':`attachment; filename="${name}.xlsx"`,
      'Cache-Control':'private, no-store',
    }});
  } catch {
    console.error({event:'inventory_daily_export_failed'});
    return new Response('Could not prepare the snapshot download.', {status:503});
  }
}
