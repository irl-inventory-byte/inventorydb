import { allowedTypes, itemType, storeForAll, type ItemType } from "@/lib/access";
import { formatAttributes } from "@/lib/attributes";
import { ITEM_TYPE_LABELS, QC_LABELS, ROLE_LABELS, STATUS_LABELS } from "@/lib/labels";
import { ACTION_LABEL, REPORT_TYPE_LABEL } from "@/lib/monthly-report";
import type { Item, QcCheck, Role } from "@/lib/schema";
import { formatIst } from "@/lib/time";
import { buildXlsx, type Cell, type SheetData } from "@/lib/xlsx";

/**
 * Item status tile → Excel download: an Excel file with every item's current status and its last
 * movement: Summary, All items, then one sheet per item type (SD cards, Rigs, Mobiles, Power Banks).
 * `only` narrows to one type. Only the item types this login can see.
 */
export async function buildInventoryStatus(role: Role, now: Date, only?: ItemType): Promise<Buffer> {
  const store = storeForAll(role);
  const types = only ? allowedTypes(role).filter((t) => t === only) : allowedTypes(role);
  const [{ items, hidden }, hubs, people, qcChecks] = await Promise.all([
    store.inventoryWithDemoCount(),
    store.list("hubs"),
    store.list("people"),
    types.includes("rig") ? store.list("qc_checks").catch(() => [] as QcCheck[]) : Promise.resolve([] as QcCheck[]),
  ]);
  // Only each item's own latest movement, never the whole history.
  const events = await store.getEventsByIds(items.map((i) => i.last_event_id).filter(Boolean));
  const eventById = new Map(events.map((e) => [e.event_id, e]));
  const hub = new Map(hubs.map((h) => [h.hub_id, h]));
  const hubName = (id: string) => hub.get(id)?.name || id;
  const city = (id: string) => (hub.get(id)?.city ?? "").trim() || hub.get(id)?.name || "";
  const person = new Map(people.map((p) => [p.person_id, p]));
  const who = (id: string) => person.get(id)?.name || id;
  const latestQc = new Map<string, string>();
  for (const c of qcChecks) latestQc.set(c.item_id, c.qc_status);
  const when = (v: string): Cell => {
    const t = Date.parse(v ?? "");
    return Number.isNaN(t) ? "" : { date: new Date(t) };
  };

  const header = [
    "Item ID", "Type", "Last status", "Current hub", "City", "Held by", "Holder role", "Home hub",
    "Last movement", "Last moved on", "Moved from", "Moved to", "Recorded by", "Note",
    "Brand", "Model", "Prism no", "Price", "QC result", "Details",
  ];
  const sheets: SheetData[] = [];
  const summary: Cell[][] = [];
  const allRows: Cell[][] = [];
  for (const type of types) {
    const ofType = items
      .filter((i) => itemType(i) === type)
      .sort((a, b) => a.item_id.localeCompare(b.item_id, undefined, { numeric: true }));
    const byStatus = new Map<string, number>();
    const rows: Cell[][] = ofType.map((i: Item) => {
      const e = eventById.get(i.last_event_id);
      const status = STATUS_LABELS[i.status] ?? i.status;
      byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
      const holder = i.current_holder ? person.get(i.current_holder) : undefined;
      return [
        i.item_id,
        ITEM_TYPE_LABELS[type] ?? type,
        status,
        hubName(i.current_hub),
        city(i.current_hub),
        i.current_holder ? who(i.current_holder) : "",
        holder ? (ROLE_LABELS[holder.role] ?? holder.role) : "",
        hubName(i.home_hub),
        e ? (ACTION_LABEL[e.action] ?? e.action) : "",
        when(e?.occurred_at || i.updated_at),
        e ? (e.from_person ? who(e.from_person) : hubName(e.from_hub)) : "",
        e ? (e.to_person ? who(e.to_person) : hubName(e.hub)) : "",
        e?.recorded_by ?? "",
        e?.note ?? "",
        i.brand,
        i.model,
        i.prism_no,
        Number.isFinite(Number(i.price)) && i.price !== "" ? { rupees: Number(i.price) } : i.price,
        type === "rig" ? (QC_LABELS[latestQc.get(i.item_id) ?? ""] ?? latestQc.get(i.item_id) ?? "") : "",
        formatAttributes(i.attributes),
      ];
    });
    sheets.push({ name: REPORT_TYPE_LABEL[type] ?? type, header, rows });
    allRows.push(...rows);
    const countOnly = type === "rig" ? hidden : 0;
    summary.push([REPORT_TYPE_LABEL[type] ?? type, "All", ofType.length + countOnly]);
    if (countOnly) summary.push(["", "Demo rigs (count only)", countOnly]);
    for (const [s, n] of [...byStatus.entries()].sort((a, b) => b[1] - a[1])) summary.push(["", s, n]);
  }
  summary.unshift([`Downloaded ${formatIst(now.toISOString())}`, "", ""]);
  // Whole-inventory download: every item together on one sheet too, then the split by type.
  const all: SheetData[] = types.length > 1 ? [{ name: "All items", header, rows: allRows }] : [];
  return buildXlsx([{ name: "Summary", header: ["Item type", "Last status", "Items"], rows: summary }, ...all, ...sheets]);
}
