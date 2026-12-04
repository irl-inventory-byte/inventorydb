import type { Hub, Item, Person } from "./schema";
import { hubCityMap, manyValues, rangeFilter, type DayRange, type Many } from "./daily-moves";
import type { Store } from "./store";
import { itemTypeOf } from "./store/event-query";
import { istTimestamp } from "./time";

/**
 * Field usage: how often each asset (rig, SD card, mobile) was used on the field.
 * "Used" = checked out on an FO's name (a check-out whose status after is "With FO").
 *
 * For the chosen India-day range, every item gets:
 *   uses      FO check-outs in the range
 *   fieldDays days those check-outs lasted: until the item's next movement, or now if still out
 *   lastUsed  its latest FO check-out ever (for "when was it last on the field")
 * and the items are split into most used, least used (used at least once) and never used (in the range).
 */

const DAY = 86_400_000;

// Out of service: hidden from the lists unless "Include out-of-service items" is ticked.
export const OUT_OF_SERVICE = new Set(["lost", "damaged", "retired", "rnd"]);

export interface UsageFilter {
  city?: Many; // FO check-outs at a hub in one of these cities; never-used items: home or current hub there
  person?: Many; // person_id(s) of FOs: only check-outs to these FOs
  model?: Many; // "Brand Model" as shown in the Model filter (one or several)
  includeOut?: boolean; // include lost / damaged / retired / R&D items
}

export interface UsageRow {
  item: Item;
  uses: number;
  fieldDays: number; // one decimal
  lastUsed: string; // ISO timestamp of the latest FO check-out ever, "" if never
  lastFo: string; // name of that FO
  fos: number; // different FOs in the range
}

export interface FieldUsage {
  used: UsageRow[]; // most used first
  never: UsageRow[]; // never used in the range; longest since last use first
  totalUses: number;
  items: number; // items in scope
}

/** "Brand Model", without repeating the brand when the model already starts with it ("SanDisk Extreme"). */
export const modelLabel = (i: Pick<Item, "brand" | "model">) => {
  const brand = (i.brand ?? "").trim();
  const model = (i.model ?? "").trim();
  if (brand && model.toLowerCase().startsWith(brand.toLowerCase())) return model;
  return [brand, model].filter(Boolean).join(" ");
};

const FO_CHECKOUT = { actions: ["check_out"], statuses: ["with_fo"] };

/** Only events of items that exist (the item types present in `items`). */
const typesOf = (items: Item[]) => [...new Set(items.map((i) => itemTypeOf(i)))];

export async function fieldUsage(
  store: Store,
  items: Item[],
  hubs: Hub[],
  people: Person[],
  range: DayRange,
  f: UsageFilter = {},
  now: Date = new Date(),
): Promise<FieldUsage> {
  const city = hubCityMap(hubs);
  const name = new Map(people.map((p) => [p.person_id, p.name]));
  const cityOf = (hub: string) => city.get(hub) ?? hub;

  const cities = new Set(manyValues(f.city));
  const persons = manyValues(f.person);
  const models = new Set(manyValues(f.model));
  const cityHubs = cities.size
    ? [...hubs.filter((h) => cities.has(city.get(h.hub_id)!)).map((h) => h.hub_id), ...[...cities].filter((c) => !city.has(c))]
    : undefined;
  const itemTypes = typesOf(items);
  const [latest, stats] = await Promise.all([
    // Latest FO check-out ever, per item.
    store.latestPerItem({ ...FO_CHECKOUT, itemTypes }, { by: "time" }),
    // FO check-outs in the range (after the FO and city filters) and how long each lasted.
    store.foUse(
      { ...rangeFilter(range), itemTypes, ...(persons.length && { toIds: persons }), ...(cityHubs && { anyHubs: cityHubs }) },
      istTimestamp(now),
    ),
  ]);
  const statsOf = new Map(stats.map((s) => [s.item_id, s]));

  const used: UsageRow[] = [];
  const never: UsageRow[] = [];
  let totalUses = 0;
  let inScope = 0;
  for (const item of items) {
    if (!f.includeOut && OUT_OF_SERVICE.has(item.status)) continue;
    if (models.size && !models.has(modelLabel(item))) continue;
    const st = statsOf.get(item.item_id);
    const last = latest.get(item.item_id);
    const uses = st?.uses ?? 0;
    if (uses === 0) {
      // Never used: the FO filter cannot apply; the city filter uses the item's home or current hub.
      if (cities.size && !cities.has(cityOf(item.home_hub)) && !cities.has(cityOf(item.current_hub))) continue;
    }
    inScope++;
    const row = {
      item,
      uses,
      fieldDays: Math.round(((st?.ms ?? 0) / DAY) * 10) / 10,
      lastUsed: last?.occurred_at ?? "",
      lastFo: last ? name.get(last.to_id) || last.to_person || last.to_id : "",
      fos: st?.fos ?? 0,
    };
    if (uses > 0) {
      totalUses += uses;
      used.push(row);
    } else never.push(row);
  }

  used.sort((a, b) => b.uses - a.uses || b.fieldDays - a.fieldDays || a.item.item_id.localeCompare(b.item.item_id));
  // Never used: never on the field at all first, then the longest since the last use.
  never.sort((a, b) => (a.lastUsed || "").localeCompare(b.lastUsed || "") || a.item.item_id.localeCompare(b.item.item_id));
  return { used, never, totalUses, items: inScope };
}

/** Choices for the usage filters: cities, FOs and models that appear in these items and FO check-outs. */
export async function usageFilterOptions(store: Store, items: Item[], hubs: Hub[], people: Person[]) {
  const itemTypes = typesOf(items);
  const [atHub, toWhom] = await Promise.all([
    store.countEvents({ ...FO_CHECKOUT, itemTypes }, ["hub"]),
    store.countEvents({ ...FO_CHECKOUT, itemTypes }, ["to_id", "to_person"]),
  ]);
  const city = hubCityMap(hubs);
  const name = new Map(people.map((p) => [p.person_id, p.name]));
  const cities = new Set<string>();
  const fos = new Map<string, string>();
  for (const i of items) for (const h of [i.home_hub, i.current_hub]) if (h) cities.add(city.get(h) ?? h);
  for (const c of atHub) if (c.hub) cities.add(city.get(c.hub) ?? c.hub);
  for (const c of [...toWhom].sort((a, b) => a.to_person.localeCompare(b.to_person))) {
    if (c.to_id && !fos.has(c.to_id)) fos.set(c.to_id, name.get(c.to_id) || c.to_person || c.to_id);
  }
  const models = new Set(items.map(modelLabel).filter(Boolean));
  return {
    cities: [...cities].filter(Boolean).sort((a, b) => a.localeCompare(b)),
    fos: [...fos.entries()].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label)),
    models: [...models].sort((a, b) => a.localeCompare(b)),
  };
}
