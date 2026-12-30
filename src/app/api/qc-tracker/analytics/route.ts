import { requireRole } from "@/lib/authz";
import { currentAllocations } from "@/lib/qc-cycle";
import { QC_TRACKER_ROLES } from "@/lib/qc-tracker";
import { getStore } from "@/lib/store";
import { istDay } from "@/lib/time";
import { analyticsTeams } from "@/app/qc-tracker/analytics-data";
import { analyticsWorkbook } from "./workbook";

import { validAnalyticsFilters, selectedPeriod } from "@/app/qc-tracker/analytics-period";

export async function GET(request: Request) {
  await requireRole(...QC_TRACKER_ROLES);
  const now = Date.now();
  const today = istDay(now);
  const params = new URL(request.url).searchParams;
  const from = params.get("from") || today;
  const to = params.get("to") || today;
  const fo = (params.get("fo") || "").trim();
  const ops = params.get("ops") || "";
  const hub = params.get("hub") || "";
  const team = params.get("team") || "";
  const period = selectedPeriod(from,to,today,params.get('period') ?? undefined);
  if (!validAnalyticsFilters({from,to,fo,ops,hub}) || (team && !analyticsTeams.includes(team))) {
    return new Response("Check the reporting dates and filters.", {status:400});
  }
  try {
    const store = getStore();
    const [rows,hubs,checks] = await Promise.all([store.list("qc_tracker"),store.list("hubs"),store.list("qc_checks")]);
    const file = await analyticsWorkbook(currentAllocations(rows,checks,now), hubs, {from,to,fo,ops,hub,period}, team, now);
    console.info(JSON.stringify({event:"qc_analytics_download",ms:Date.now()-now,bytes:file.length}));
    return new Response(new Uint8Array(file), {headers:{
      "Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition":`attachment; filename="QC-Analytics-${from}-to-${to}.xlsx"`,
      "Cache-Control":"private, no-store",
    }});
  } catch {
    console.error(JSON.stringify({event:"qc_analytics_download_failed",ms:Date.now()-now}));
    return new Response("Could not generate the analytics workbook. Please retry.", {status:500});
  }
}
