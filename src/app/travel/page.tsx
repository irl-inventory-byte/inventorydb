import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import { istDate } from "@/lib/time";
import { withRoles } from "@/lib/mmt";
import { readMmtSheet } from "@/lib/mmt-sheet";
import { getStore } from "@/lib/store";
import { canUseTravelDesk } from "@/lib/travel";
import { travelIfoTile } from "@/lib/ifo-access";
import TravelDashboard from "./TravelDashboard";

/**
 * TRAVEL DESK: the Travel Expense Analytics Report, read live from the "MMT Bookings" Google Sheet tab
 * (lib/mmt-sheet.ts, re-read at most once a minute; the page refreshes itself every minute). Same logins as
 * before (travel desk + admins). The older hand-entered booking log is at /travel/log.
 */
export default async function TravelDeskPage({ searchParams }: PageProps<"/travel">) {
  const user = await requireRole();
  const fullAccess = canUseTravelDesk(user);
  if (!fullAccess && !travelIfoTile(user, "/travel")) redirect("/?denied=1");
  const sp = await searchParams;
  const [sheet, people, hubs] = await Promise.all([readMmtSheet(), getStore().list("people"), getStore().list("hubs")]);
  const activeCities = [...new Set(hubs.filter((h) => h.active !== "false").map((h) => (h.city || h.name).trim()).filter(Boolean))];
  return (
    <TravelDashboard
      today={istDate(new Date())}
      rows={withRoles(sheet.rows, people)}
      readAt={sheet.readAt}
      undated={sheet.undated}
      error={sheet.error}
      fullAccess={fullAccess}
      activeCities={activeCities}
      initialFrom={one(sp.from) ?? ""}
      initialTo={one(sp.to) ?? ""}
      initialBy={one(sp.by) ?? ""}
      initialRole={one(sp.role) ?? ""}
      initialMode={one(sp.mode) ?? ""}
      initialPay={one(sp.pay) ?? ""}
      initialCity={one(sp.city) ?? ""}
    />
  );
}
