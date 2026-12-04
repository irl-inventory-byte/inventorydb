import type { Hub, ItemEvent, Person } from "./schema";
import type { EventFilter } from "./store/backend";
import type { Store } from "./store";
import { istDate } from "./time";

const DAY = 86_400_000;

export interface MoveDay {
  date: string; // YYYY-MM-DD, India day
  sent: number; // check-outs
  received: number; // check-ins
  corrected: number; // corrections (shown in the tooltip and table only)
}

/** A date range in India days, both ends included: "2026-10-07" … "2026-10-20". */
export interface DayRange {
  from: string;
  to: string;
}

export const MAX_RANGE_DAYS = 92; // about 3 months; longer ranges are cut to the last 92 days

const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(dayMs(v));
const addDays = (iso: string, n: number) => new Date(dayMs(iso) + n * DAY).toISOString().slice(0, 10);

/**
 * The range to show from the ?mfrom= / ?mto= values. Missing or invalid → the last `defaultDays` days up to
 * today (India). From after To → swapped. Longer than MAX_RANGE_DAYS → cut to the last MAX_RANGE_DAYS days.
 */
export function pickRange(
  fromRaw: string,
  toRaw: string,
  now: Date,
  defaultDays = 14,
  maxDays = MAX_RANGE_DAYS,
): DayRange & { days: number; cut: boolean } {
  const today = istDate(now);
  let to = isDay(toRaw) ? toRaw : today;
  let from = isDay(fromRaw) ? fromRaw : addDays(to, -(defaultDays - 1));
  if (from > to) [from, to] = [to, from];
  let cut = false;
  if ((dayMs(to) - dayMs(from)) / DAY + 1 > maxDays) {
    from = addDays(to, -(maxDays - 1));
    cut = true;
  }
  return { from, to, days: Math.round((dayMs(to) - dayMs(from)) / DAY) + 1, cut };
}

/** One value or several (a multi-select); empty = no filter. */
export type Many = string | readonly string[] | undefined;

export interface MoveFilter {
  person?: Many; // person_id(s): only handovers one of these people sent or received
  city?: Many; // only handovers to or from a hub in one of these cities
  role?: Many; // only handovers sent or received by someone with one of these roles (fo, ifo, im, …)
}

/** The chosen values as a list, from one value, several, or "a,b" text. */
export function manyValues(v: Many): string[] {
  const list = typeof v === "string" ? [v] : v ? [...v] : [];
  return [...new Set(list.flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean))];
}

/** City of a hub: its City column, or its name when City is blank. */
export const hubCityMap = (hubs: Hub[]) => new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));

/** A test for the person / city / role filter (each may hold several values). `roleOf` gives a person's role. */
export function moveMatcher(f: MoveFilter, city: Map<string, string>, roleOf: Map<string, string> = new Map()) {
  const persons = new Set(manyValues(f.person));
  const roles = new Set(manyValues(f.role));
  const cities = new Set(manyValues(f.city));
  return (e: ItemEvent): boolean => {
    if (persons.size && !persons.has(e.from_id) && !persons.has(e.to_id)) return false;
    if (roles.size && !roles.has(roleOf.get(e.from_id) ?? "") && !roles.has(roleOf.get(e.to_id) ?? "")) return false;
    if (cities.size) {
      const here = city.get(e.hub) ?? e.hub;
      const from = city.get(e.from_hub) ?? e.from_hub;
      if (!cities.has(here) && !cities.has(from)) return false;
    }
    return true;
  };
}

/** Does this handover match the person / city / role filter? `roleOf` gives a person's role. */
export function matchesMove(e: ItemEvent, f: MoveFilter, city: Map<string, string>, roleOf: Map<string, string> = new Map()): boolean {
  return moveMatcher(f, city, roleOf)(e);
}

/** The IST-day range as an event time filter: from 00:00 IST on `from` up to (not including) the day after `to`. */
export function rangeFilter(range: DayRange): Pick<EventFilter, "since" | "until"> {
  return { since: `${range.from}T00:00:00+05:30`, until: `${addDays(range.to, 1)}T00:00:00+05:30` };
}

/**
 * The person / city / role filter as a database event filter. City and role are turned into lists of hub
 * and person ids here; a city value that is not a known hub's city is also matched as a raw hub value,
 * the same as moveMatcher.
 */
export function moveEventFilter(f: MoveFilter, hubs: Hub[], people: Person[]): EventFilter {
  const out: EventFilter = {};
  const persons = manyValues(f.person);
  const roles = new Set(manyValues(f.role));
  const cities = new Set(manyValues(f.city));
  if (persons.length) out.people = persons;
  if (roles.size) out.alsoPeople = people.filter((p) => roles.has(p.role)).map((p) => p.person_id);
  if (cities.size) {
    const city = hubCityMap(hubs);
    const ids = hubs.filter((h) => cities.has(city.get(h.hub_id)!)).map((h) => h.hub_id);
    // A raw value only stands for itself when it is not a known hub id (known hubs go by their city).
    out.anyHubs = [...ids, ...[...cities].filter((c) => !city.has(c))];
  }
  return out;
}

const MOVE_ACTIONS = ["check_out", "receive", "correct", "reassign_home_hub"];

/**
 * Items sent and received per India day from range.from to range.to (oldest first, quiet days as zeros),
 * after the person / city / role filter, counted in the database. `store` should already be limited to
 * the chosen item types.
 */
export async function dailyMoves(
  store: Store,
  hubs: Hub[],
  range: DayRange,
  f: MoveFilter = {},
  people: Person[] = [],
): Promise<MoveDay[]> {
  const counts = await store.countEvents(
    { ...moveEventFilter(f, hubs, people), ...rangeFilter(range), actions: MOVE_ACTIONS },
    ["day", "action"],
  );
  const out: MoveDay[] = [];
  const index = new Map<string, MoveDay>();
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
    const day = { date: d, sent: 0, received: 0, corrected: 0 };
    out.push(day);
    index.set(day.date, day);
  }
  for (const c of counts) {
    const day = index.get(c.day);
    if (!day) continue;
    if (c.action === "check_out") day.sent += c.n;
    else if (c.action === "receive") day.received += c.n;
    else day.corrected += c.n;
  }
  return out;
}

/**
 * Choices for the filters: every person, city and role that appears in the handovers of the chosen
 * date range, so the lists only offer choices that can show something. Sorted A–Z.
 */
export async function moveFilterOptions(store: Store, hubs: Hub[], people: Person[], range: DayRange) {
  const base: EventFilter = { ...rangeFilter(range), actions: ["check_out", "receive"] };
  const [senders, receivers, at, from] = await Promise.all([
    store.countEvents(base, ["from_id", "from_person"]),
    store.countEvents(base, ["to_id", "to_person"]),
    store.countEvents(base, ["hub"]),
    store.countEvents(base, ["from_hub"]),
  ]);
  const city = hubCityMap(hubs);
  const name = new Map(people.map((p) => [p.person_id, p.name]));
  const roleOf = new Map(people.map((p) => [p.person_id, p.role as string]));
  const roles = new Set<string>();
  const personIds = new Map<string, string>();
  const cities = new Set<string>();
  const pairs: [string, string][] = [
    ...senders.map((c) => [c.from_id, c.from_person] as [string, string]),
    ...receivers.map((c) => [c.to_id, c.to_person] as [string, string]),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  for (const [id, label] of pairs) {
    if (id && !personIds.has(id)) personIds.set(id, name.get(id) || label || id);
    const role = id ? roleOf.get(id) : undefined;
    if (role) roles.add(role);
  }
  for (const c of at) if (c.hub) cities.add(city.get(c.hub) ?? c.hub);
  for (const c of from) if (c.from_hub) cities.add(city.get(c.from_hub) ?? c.from_hub);
  return {
    people: [...personIds.entries()]
      .map(([id, label]) => ({ id, label, role: roleOf.get(id) ?? "" }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    roles: [...roles].sort((a, b) => a.localeCompare(b)),
    cities: [...cities].filter(Boolean).sort((a, b) => a.localeCompare(b)),
  };
}

/** Short number for a bar label: 950, 1.2k, 12k. */
export const compact = (v: number) => (v < 1000 ? String(v) : v < 10000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${Math.round(v / 1000)}k`);
export interface MoveHour {
  hour: number; // 0–23, India time
  sent: number; // check-outs
  received: number; // check-ins
}

/**
 * Items sent and received per hour of the day (India time, 00:00–23:59), added up over every day from
 * range.from to range.to, after the same person / city / role filter as the day chart. Shows the busy hours.
 */
export async function hourlyMoves(
  store: Store,
  hubs: Hub[],
  range: DayRange,
  f: MoveFilter = {},
  people: Person[] = [],
): Promise<MoveHour[]> {
  const counts = await store.countEvents(
    { ...moveEventFilter(f, hubs, people), ...rangeFilter(range), actions: ["check_out", "receive"] },
    ["hour", "action"],
  );
  const out: MoveHour[] = Array.from({ length: 24 }, (_, hour) => ({ hour, sent: 0, received: 0 }));
  for (const c of counts) {
    const slot = out[Number(c.hour)];
    if (!slot || c.hour === "") continue;
    if (c.action === "check_out") slot.sent += c.n;
    else slot.received += c.n;
  }
  return out;
}
