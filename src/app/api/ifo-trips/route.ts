import { deliveries,routeLabel } from '@/lib/ifo-stops';
import { includesHub } from "@/lib/ifo-cities";
import { requireRole } from "@/lib/authz";
import { canAccessIfoRecords } from "@/lib/ifo-access";
import { listTrips } from "@/lib/ifo-trip-store";
import { modeOf, photoVerified, receiptsOf, TRIP_ITEMS } from "@/lib/ifo-trip";
import { buildXlsx } from "@/lib/xlsx";
import { formatIst } from "@/lib/time";

export async function GET(request: Request) {
  const user = await requireRole();
  if (!canAccessIfoRecords(user)) return new Response("IFO desk access required.", {status:403});
  const q = new URL(request.url).searchParams;
  const arrivals = q.get("view") === "arrivals";
  const date = q.get("date"), city = q.get("city"), ifo = q.get("ifo");
  if ((date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) || (city && city.length > 160) || (ifo && ifo.length > 160))
    return new Response("Invalid IFO filters.", {status:400});
  try {
    const records = await listTrips();
    const trips = (arrivals ? records.flatMap(deliveries) : records).filter(t => (!arrivals || !t.cancel_at) && (!ifo || t.ifo_id === ifo) &&
      (!date || date === t.travel_date) && (!city || includesHub(t.from_city, city) || includesHub(t.to_city, city)));
    const name = arrivals ? "IFO arrivals" : "IFO trips";
    const file = buildXlsx([{
      name,
      header: ["Trip ID","IFO","Date","Time (IST)","From","To","Mode","Created by","Arrival (IST)","Result","Checked by","Notes",
        "Receipts","Photos","Verified photos",...TRIP_ITEMS.flatMap(([,label])=>[`${label} planned`,`${label} received`]),"Trip note"],
      rows: trips.map(t=>{
        const photos = [...Object.values(t.photos ?? {}), ...Object.values(t.checkins).flatMap(c=>c?.photo ? [c] : [])];
        return [t.trip_id,t.ifo_name,t.travel_date,t.travel_time,t.from_city,routeLabel(t),modeOf(t),t.created_by,
          t.checkins.arrived ? formatIst(t.checkins.arrived.at) : "",t.cancel_at ? "Cancelled" : t.result || "Pending",
          t.received_by,t.received_note,receiptsOf(t).length,photos.length,photos.filter(photoVerified).length,
          ...TRIP_ITEMS.flatMap(([key])=>[t.items[key] ?? 0,t.result ? t.received[key] ?? 0 : ""]),t.trip_note ?? ""];
      }),
    }]);
    return new Response(new Uint8Array(file), {headers:{
      "Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition":`attachment; filename="${name.replace(" ","-")}.xlsx"`,
      "Cache-Control":"private, no-store",
    }});
  } catch {
    console.error({event:"ifo_records_export_failed",arrivals});
    return new Response("Could not download IFO records. Please try again.", {status:500});
  }
}
