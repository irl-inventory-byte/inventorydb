import { requireRole } from "@/lib/authz";
import { getStore, getSwitching } from "@/lib/store";
import { rigHomeHub } from "@/lib/rig-hub";
import { receiptQuery } from "./receipt-query";
import type { ReceiptRow } from "./receipts";
import { LabelStation } from "./LabelStation";
import { labelField } from "./model";
export default async function Page() {
  const user = await requireRole("admin", "im", "qc", "hardware");
  const pool = getSwitching()?.pool;
  if (!pool) return <p>Handoff history requires the inventory database.</p>;
  const store = getStore();
  const [people, hubs, history] = await Promise.all([
    user.viewOnly ? [] : store.list("people"),
    user.viewOnly ? [] : store.list("hubs"),
    pool.query<ReceiptRow>(receiptQuery),
  ]);
  const canCheckout = !user.viewOnly && (user.role === "admin" || user.role === "qc");
  const cityByHub = new Map(hubs.map(h => [h.hub_id, h.city || h.name]));
  const officers = canCheckout ? people
    .filter(p => p.active !== "false" && (p.role === "fo" || p.role === "ifo") && labelField(p.name))
    .map(p => ({
      id: p.person_id, role: p.role, name: p.name.trim(), city: cityByHub.get(p.hub) || "",
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.city.localeCompare(b.city)) : [];
  return (
    <LabelStation
      key={user.viewOnly ? "viewer" : user.role}
      initial={history.rows}
      stamp={new Date().getTime()}
      role={user.role}
      readOnly={user.viewOnly}
      person={user.personId || ""}
      home={rigHomeHub(hubs)?.hub_id || ""}
      officers={officers}
      staff={people
        .filter(
          (p) =>
            p.active !== "false" && ["im", "qc", "hardware"].includes(p.role),
        )
        .map((p) => ({
          id: p.person_id,
          name: p.name,
          role: p.role,
          hub: p.hub,
        }))}
      hubs={hubs
        .filter((h) => h.active !== "false")
        .map((h) => ({ id: h.hub_id, name: h.name, city: h.city || h.name }))}
    />
  );
}
