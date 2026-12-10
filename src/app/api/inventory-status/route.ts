import { ITEM_STATUS_ROLES, typeParam } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { buildInventoryStatus } from "@/lib/inventory-status";
import { REPORT_TYPE_LABEL } from "@/lib/monthly-report";
import { istDate } from "@/lib/time";

/**
 * Item status tile → Excel of every item's last status.
 *   GET /api/inventory-status            all types (Summary, All items, one sheet per type)
 *   GET /api/inventory-status?type=rig   one type only
 */
export async function GET(request: Request) {
  const me = await requireRole(...ITEM_STATUS_ROLES);
  const type = typeParam(new URL(request.url).searchParams.get("type") ?? "", me.role);
  const now = new Date();
  const file = await buildInventoryStatus(me.role, now, type || undefined);
  const part = type ? `${REPORT_TYPE_LABEL[type] ?? type}-`.replace(/\s+/g, "-") : "";
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="Item-status-${part}${istDate(now)}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
