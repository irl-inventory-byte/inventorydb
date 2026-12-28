import { requireRole } from "@/lib/authz";
import { returnHistory } from "@/lib/qc-return";
import { QC_TRACKER_ROLES } from "@/lib/qc-tracker";
import { getStore } from "@/lib/store";

export async function GET(request: Request) {
  await requireRole(...QC_TRACKER_ROLES);
  const ticket = new URL(request.url).searchParams.get("ticket");
  if (!ticket || !/^[\w-]{1,100}$/.test(ticket)) return new Response(null, { status: 400 });
  const history = await returnHistory(getStore(), ticket);
  return Response.json(history, { headers: { "Cache-Control": "private, no-store" } });
}
