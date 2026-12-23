import { LATE_AFTER_HOURS, computeDashboard, lastMoveTimes, loadEventFacts, type EventFacts } from "./dashboard";
import type { Store } from "./store";
import { ROLE_LABELS, STATUS_LABELS } from "./labels";
import type { Hub, Item, ItemEvent, Person, Status } from "./schema";
import { formatIst, timeOf } from "./time";
import { lastEventsFor } from "./event-lookup";
import { LONG_HELD_DAYS } from "./rsm";

/**
 * Shared "Need attention" row builder for the standalone /attention page and its PDF download
 * (src/app/attention/page.tsx, src/app/api/attention/pdf/route.ts). Deliberately a separate module
 * from src/app/dashboard/page.tsx's own "Needs attention" block, which it mirrors on purpose rather
 * than sharing code with — the dashboard page's version stays untouched, and this one is scoped to
 * ALL item types at once (Rigs, SD cards, Mobiles, Power banks), not just whichever type tab is
 * selected there. See dashboard/page.tsx for the original this was adapted from.
 */

export const TYPE_NAME: Record<string, string> = { sd_card: "SD card", rig: "Rig", mobile: "Mobile", power_bank: "Power bank" };

/** A time as an IST date, e.g. "8 Oct 2026". */
const IST_DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const istDay = (t: number) => IST_DAY.format(new Date(t));

const inventory = (params: Record<string, string>) => `/inventory?${new URLSearchParams(params)}`;

export interface AttentionItem {
  key: string;
  person: string;
  role: string;
  city: string;
  sentBy: string;
  items: number;
  hours: number | null;
  outFor: string;
  issue: string;
  href: string;
}

export interface DelayedRow {
  id: string;
  type: string;
  person: string;
  role: string;
  city: string;
  sentBy: string;
  sentOn: string;
  sentAt: string;
  status: string;
  hours: number;
  issue: string;
  href: string;
  count: number;
  key: string;
}

export interface AttentionReport {
  attention: AttentionItem[];
  delayed: Omit<DelayedRow, "count" | "key">[];
  shownDelayed: DelayedRow[];
  byType: Map<string, number>;
}

export function howLong(hours: number): string {
  return hours < 48 ? `${Math.floor(hours)} hours` : `${Math.floor(hours / 24)} days`;
}

export interface AttentionFilters {
  minDays?: number; // out for more than this many days; 0/undefined = no cutoff beyond LATE_AFTER_HOURS
  type?: string; // r.type, e.g. "SD card" — blank = all
  role?: string; // r.role, e.g. "FO", "IFO", "Hub" — blank = all
  city?: string; // r.city — blank = all
}

/** Narrows an already-built shownDelayed/delayed list down to one page's (or the PDF's) filters. */
export function filterDelayed<T extends { hours: number; type: string; role: string; city: string }>(
  rows: T[],
  f: AttentionFilters,
): T[] {
  return rows.filter(
    (r) =>
      (!f.minDays || r.hours > f.minDays * 24) &&
      (!f.type || r.type === f.type) &&
      (!f.role || r.role === f.role) &&
      (!f.city || r.city === f.city),
  );
}

/** Distinct Type / Role / City values across a shownDelayed list, for building filter dropdowns. */
export function filterOptions<T extends { type: string; role: string; city: string }>(rows: T[]) {
  const uniq = (values: string[]) => [...new Set(values.filter(Boolean))].sort();
  return {
    types: uniq(rows.map((r) => r.type)),
    // Every role is always offered (even with nothing held right now), plus any other label a row uses.
    roles: uniq([...Object.values(ROLE_LABELS), "Hub", ...rows.map((r) => r.role)]),
    cities: uniq(rows.map((r) => r.city)),
  };
}

/** What buildAttentionReport needs from the event history: EventFacts plus each item's last_event_id row. */
export interface AttentionFacts extends EventFacts {
  byEventId: ReadonlyMap<string, ItemEvent>;
}

export async function loadAttentionFacts(store: Store, items: Item[], now: Date): Promise<AttentionFacts> {
  const [facts, byEventId] = await Promise.all([loadEventFacts(store, now, 14), lastEventsFor(store, items)]);
  return { ...facts, byEventId };
}

/** Everything needing attention right now, across every item type passed in. Pure, like computeDashboard. */
export function buildAttentionReport(items: Item[], facts: AttentionFacts, people: Person[], hubs: Hub[], now: Date): AttentionReport {
  const d = computeDashboard(items, facts, people, hubs, { hub: "", days: 14, now });

  const attention: AttentionItem[] = [];
  const attentionLate = new Map<string, Item[]>();
  const seen = new Set<string>();

  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const holderCities = new Map<string, Set<string>>();
  for (const i of items) {
    if (!i.current_holder || i.status === "in_stock") continue;
    const set = holderCities.get(i.current_holder) ?? new Set<string>();
    set.add(hubCity.get(i.current_hub) ?? i.current_hub);
    holderCities.set(i.current_holder, set);
  }
  const personHub = new Map(people.map((p) => [p.person_id, p.hub]));

  const eventById = facts.byEventId;
  const personName = new Map(people.map((p) => [p.person_id, p.name]));
  const senders = (list: Item[]) => {
    const count = new Map<string, number>();
    for (const i of list) {
      const e = eventById.get(i.last_event_id);
      const who = (e?.from_person || personName.get(e?.from_id ?? "") || e?.from_id || "").trim();
      if (who) count.set(who, (count.get(who) ?? 0) + 1);
    }
    const sorted = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (sorted.length === 0) return "—";
    if (sorted.length === 1) return sorted[0][0];
    const shown = sorted.slice(0, 3).map(([who, c]) => `${who} (${c})`).join(", ");
    return sorted.length > 3 ? `${shown} +${sorted.length - 3} more` : shown;
  };
  const lastMove = lastMoveTimes(facts);
  const hoursOut = (i: Item) => {
    const t = lastMove.get(i.item_id) ?? Date.parse(i.updated_at);
    return Number.isNaN(t) ? 0 : Math.max(0, (now.getTime() - t) / 3_600_000);
  };
  const isLate = (i: Item) => hoursOut(i) > LATE_AFTER_HOURS;
  const lateWith = (id: string, status: Status) => items.filter((i) => i.current_holder === id && i.status === status && isLate(i));
  const sentToPerson = (id: string, status: Status) => senders(lateWith(id, status));
  const sentToHub = (hubId: string) => senders(items.filter((i) => i.status === "pending" && i.current_hub === hubId && isLate(i)));
  const cityOfPerson = (id: string, status: Status) => {
    const late = [...new Set(lateWith(id, status).map((i) => hubCity.get(i.current_hub) ?? i.current_hub))].filter(Boolean);
    if (late.length) return late.sort().join(", ");
    const set = holderCities.get(id);
    if (set && set.size) return [...set].filter(Boolean).sort().join(", ");
    const hub = personHub.get(id);
    return hub ? (hubCity.get(hub) ?? hub) : "—";
  };

  const push = (row: AttentionItem, late: Item[]) => {
    attention.push(row);
    attentionLate.set(row.key, late);
  };

  for (const g of d.late) {
    seen.add(g.key);
    if (g.kind === "pending") {
      push(
        {
          key: `late-pending-${g.key}`,
          person: g.label,
          role: "Hub",
          city: hubCity.get(g.key) ?? g.key,
          sentBy: sentToHub(g.key),
          items: g.count,
          hours: g.oldestHours,
          outFor: howLong(g.oldestHours),
          issue: "Sent, not received",
          href: `/handover/receive?${new URLSearchParams({ hub: g.key })}`,
        },
        items.filter((i) => i.status === "pending" && i.current_hub === g.key && isLate(i)),
      );
    } else {
      const status: Status = g.kind === "fo" ? "with_fo" : "traveling";
      push(
        {
          key: `late-${g.kind}-${g.key}`,
          person: g.label,
          role: g.kind === "fo" ? "FO" : "IFO",
          city: cityOfPerson(g.key, status),
          sentBy: sentToPerson(g.key, status),
          items: g.count,
          hours: g.oldestHours,
          outFor: howLong(g.oldestHours),
          issue: g.kind === "fo" ? "Not returned" : "Not arrived",
          href: inventory({ holder: g.key, status }),
        },
        lateWith(g.key, status),
      );
    }
  }

  const heldBy = new Map<string, { status: Status; count: number; hours: number }>();
  for (const i of items) {
    if (i.status !== "with_rig" && i.status !== "with_internal") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= LATE_AFTER_HOURS) continue;
    const g = heldBy.get(i.current_holder) ?? { status: i.status, count: 0, hours: 0 };
    g.count++;
    g.hours = Math.max(g.hours, hours);
    heldBy.set(i.current_holder, g);
  }
  for (const [personId, g] of heldBy) {
    const person = people.find((p) => p.person_id === personId);
    push(
      {
        key: `late-held-${personId}`,
        person: person?.name ?? personId,
        role: person ? ROLE_LABELS[person.role] : g.status === "with_rig" ? "Rig team" : "Internal",
        city: cityOfPerson(personId, g.status),
        sentBy: sentToPerson(personId, g.status),
        items: g.count,
        hours: g.hours,
        outFor: howLong(g.hours),
        issue: "Not returned",
        href: inventory({ holder: personId, status: g.status }),
      },
      lateWith(personId, g.status),
    );
  }

  // Demo rigs with an RSM (lib/rsm.ts): sent but not received after LATE_AFTER_HOURS, or held over
  // LONG_HELD_DAYS. One row per RSM and state.
  const rsmGroups = new Map<string, { personId: string; status: Status; list: Item[]; hours: number }>();
  for (const i of items) {
    if (i.status !== "pending_rsm" && i.status !== "with_rsm") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= (i.status === "with_rsm" ? LONG_HELD_DAYS * 24 : LATE_AFTER_HOURS)) continue;
    const key = `${i.status}|${i.current_holder}`;
    const g = rsmGroups.get(key) ?? { personId: i.current_holder, status: i.status, list: [], hours: 0 };
    g.list.push(i);
    g.hours = Math.max(g.hours, hours);
    rsmGroups.set(key, g);
  }
  for (const g of rsmGroups.values()) {
    const person = people.find((p) => p.person_id === g.personId);
    push(
      {
        key: `late-rsm-${g.status}-${g.personId}`,
        person: person?.name ?? g.personId,
        role: ROLE_LABELS.rsm,
        city: cityOfPerson(g.personId, g.status),
        sentBy: senders(g.list),
        items: g.list.length,
        hours: g.hours,
        outFor: howLong(g.hours),
        issue: g.status === "pending_rsm" ? "Demo rig sent, not received" : `Demo rig held over ${LONG_HELD_DAYS} days`,
        href: inventory({ holder: g.personId, status: g.status }),
      },
      g.list,
    );
  }

  const heldByHardware = new Map<string, { count: number; hours: number }>();
  for (const i of items) {
    if (i.status !== "with_hardware") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= LATE_AFTER_HOURS) continue;
    const g = heldByHardware.get(i.current_holder) ?? { count: 0, hours: 0 };
    g.count++;
    g.hours = Math.max(g.hours, hours);
    heldByHardware.set(i.current_holder, g);
  }
  for (const [personId, g] of heldByHardware) {
    const person = people.find((p) => p.person_id === personId);
    push(
      {
        key: `late-hardware-${personId}`,
        person: person?.name ?? personId,
        role: person ? ROLE_LABELS[person.role] : "Hardware",
        city: cityOfPerson(personId, "with_hardware"),
        sentBy: sentToPerson(personId, "with_hardware"),
        items: g.count,
        hours: g.hours,
        outFor: howLong(g.hours),
        issue: "Not sent to IM",
        href: inventory({ holder: personId, status: "with_hardware" }),
      },
      lateWith(personId, "with_hardware"),
    );
  }

  // Stock sitting with an IM (status in_stock, kept per hub) for more than LATE_AFTER_HOURS hours.
  // The user asked to see all of it, however old. One row per hub and the IM who received it (the person
  // holding it); stock with no receiving IM on record shows as "<hub> stock".
  const hubLabel = new Map(hubs.map((h) => [h.hub_id, h.name || h.hub_id]));
  // Who has the stock: the person it was sent to, else (stock added or corrected straight into the hub)
  // the person who recorded that, matched by their login email in Manage people.
  const personByLogin = new Map(people.filter((p) => p.linked_user).map((p) => [p.linked_user.trim().toLowerCase(), p]));
  const receiverOf = (i: Item) => {
    const e = eventById.get(i.last_event_id);
    const to = (e?.to_person || personName.get(e?.to_id ?? "") || "").trim();
    if (to) return to;
    return personByLogin.get((e?.recorded_by ?? "").trim().toLowerCase())?.name.trim() ?? "";
  };
  const stockByHolder = new Map<string, Item[]>();
  for (const i of items) {
    if (i.status !== "in_stock" || !i.current_hub || hoursOut(i) <= LATE_AFTER_HOURS) continue;
    const k = `${i.current_hub}|${receiverOf(i)}`;
    stockByHolder.set(k, [...(stockByHolder.get(k) ?? []), i]);
  }
  // Team stores (hubs such as "Rig_team_BLR" or "Internal team") are the team's stock, not an IM's.
  const hubTeam = (hubId: string) => {
    const n = `${hubId} ${hubLabel.get(hubId) ?? ""}`.toLowerCase();
    return /\brig[\s_-]*team|\brig\b/.test(n) ? "Rig team" : /internal/.test(n) ? "Internal" : /hardware/.test(n) ? "Hardware team" : "";
  };
  for (const [k, list] of stockByHolder) {
    const [hubId, im] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
    const hours = Math.max(...list.map(hoursOut));
    // The holder's own role when they are in Manage people, else the team the hub belongs to, else IM.
    const holder = people.find((p) => p.person_id === eventById.get(list[0].last_event_id)?.to_id) ?? people.find((p) => !!im && p.name.trim() === im);
    const holderRole = holder && holder.role !== "admin" && holder.role !== "viewer" ? ROLE_LABELS[holder.role] : "";
    const role = holderRole || hubTeam(hubId) || "IM";
    push(
      {
        key: `late-stock-${k}`,
        person: im || `${hubLabel.get(hubId) ?? hubId} stock`,
        role,
        city: hubCity.get(hubId) ?? hubId,
        sentBy: senders(list),
        items: list.length,
        hours,
        outFor: howLong(hours),
        issue: `In stock with ${role === "IM" ? "IM" : role.toLowerCase()}`,
        href: inventory({ hub: hubId, status: "in_stock" }),
      },
      list,
    );
  }

  attention.sort((a, b) => (b.hours ?? -1) - (a.hours ?? -1) || b.items - a.items);

  const delayed = attention
    .flatMap((a) =>
      (attentionLate.get(a.key) ?? []).map((i) => {
        const e = eventById.get(i.last_event_id);
        const sentAt = lastMove.get(i.item_id) ?? Date.parse(i.updated_at);
        return {
          id: i.item_id,
          type: TYPE_NAME[i.item_type] ?? i.item_type,
          person: a.person,
          role: a.role,
          city: hubCity.get(i.current_hub) ?? i.current_hub,
          sentBy: (e?.from_person || personName.get(e?.from_id ?? "") || e?.from_id || "—").trim() || "—",
          sentOn: Number.isNaN(sentAt) ? "—" : istDay(sentAt),
          sentAt: Number.isNaN(sentAt) ? "—" : formatIst(new Date(sentAt).toISOString()),
          status: STATUS_LABELS[i.status] ?? i.status,
          hours: hoursOut(i),
          issue: a.issue,
          href: a.href,
        };
      }),
    )
    .sort((x, y) => y.hours - x.hours || x.id.localeCompare(y.id));

  const groups = new Map<string, DelayedRow>();
  for (const r of delayed) {
    const k = [r.type, r.person, r.role, r.city, r.sentBy, r.sentOn, r.issue].join("|");
    const g = groups.get(k);
    if (g) {
      g.count++;
      g.hours = Math.max(g.hours, r.hours);
    } else groups.set(k, { ...r, count: 1, key: k });
  }
  const shownDelayed = [...groups.values()].sort((x, y) => y.hours - x.hours || y.count - x.count);

  const byType = new Map<string, number>();
  for (const r of delayed) byType.set(r.type, (byType.get(r.type) ?? 0) + 1);

  return { attention, delayed, shownDelayed, byType };
}
/**
 * The note to show beside each delayed item: its newest note, but only one written during the item's CURRENT hold
 * (since its last send / receive). A note from an earlier hold (e.g. "On Field" from 1 Dec on an item sent again on
 * 20 Dec) is history, not about this delay (user 2026-12-23: "in comment date and time coming wrong"). The full
 * notes log still lists every note. `notes` must be newest first; `hours` is how long the item has been out.
 */
export function currentHoldNotes<N extends { item_id: string; recorded_at: string }>(
  notes: readonly N[],
  rows: readonly { id: string; hours: number }[],
  now: Date,
): Map<string, N> {
  // A minute of slack: a note saved in the same minute as the move still counts.
  const since = new Map(rows.map((r) => [r.id, now.getTime() - r.hours * 3_600_000 - 60_000] as const));
  const out = new Map<string, N>();
  for (const note of notes) {
    const from = since.get(note.item_id);
    if (from === undefined || out.has(note.item_id)) continue;
    const at = timeOf(note.recorded_at);
    if (Number.isFinite(at) && at >= from) out.set(note.item_id, note);
  }
  return out;
}
