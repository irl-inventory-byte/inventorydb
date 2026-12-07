import { requireRole } from "@/lib/authz";
import { buildInventoryStatus } from "@/lib/inventory-status";
import { istDate } from "@/lib/time";

/** Inventory → "Download last status": every item's current status, one sheet per item type (see buildInventoryStatus). */
export async function GET() {
  const me = await requireRole();
  const now = new Date();
  const file = await buildInventoryStatus(me.role, now);
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="Inventory-last-status-${istDate(now)}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
