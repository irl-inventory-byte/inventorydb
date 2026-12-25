import { VIEW_ROLES, storeFor } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { demoRigFiltersFrom, demoRigsWorkbook } from "@/lib/demo-rigs-excel";
import { canManageDemoRigs, filterDemoRigs, loadDemoRigRows } from "@/lib/rsm";
import { istDate } from "@/lib/time";

/** Demo rigs page → Excel of the demo rigs shown (same filters). Approved demo rig accounts only. */
export async function GET(request: Request) {
  const me = await requireRole(...VIEW_ROLES);
  if (!canManageDemoRigs(me)) return new Response("Demo rig access required.", { status: 403 });
  const { rows: all } = await loadDemoRigRows(storeFor(me.role, "rig"));
  const rows = filterDemoRigs(all, demoRigFiltersFrom(new URL(request.url).searchParams));
  const file = demoRigsWorkbook(rows);
  const now = new Date();
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="Demo-rigs-${istDate(now)}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
