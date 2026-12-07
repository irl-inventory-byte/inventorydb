import type { EventCount } from "@/lib/store/backend";

/**
 * Hourly FO / IFO headcount and handover analytics (the Headcount page). Pure, so it can be checked without a
 * browser. Inputs are store.countEvents rows (worked out in the database from the hourly totals):
 *   - out:  check-outs to an FO / IFO, by day, hour, hub, to_id
 *   - back: receives from an FO / IFO, by day, hour, hub, from_id
 *   - moves: every check-out and receive, by day, hour, hub, action
 *
 * Headcount = different FOs / IFOs who took or returned kit in that hour (a person counted once per hour, even
 * with several handovers). Transactions = items handed over (one row per item, like "Items moved per day").
 * City = the city of the hub where the handover was recorded.
 */

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export const WEEKS_SHOWN = 7;

export type Mode = "avg" | "sum";

export interface HeadcountInput {
  out: EventCount[];
  back: EventCount[];
  moves: EventCount[];
  /** person_id → "fo" | "ifo" (only FOs / IFOs) */
  roleOf: Map<string, string>;
  /** hub_id → city (hubs without a city use their name) */
  cityOf: Map<string, string>;
  /** first and last IST day of the selected range, YYYY-MM-DD */
  from: string;
  to: string;
  /** Mondays of the week-on-week weeks, oldest first; each week ends at `today` at the latest */
  weekStarts: string[];
  today: string;
}

export interface HourRow {
  hour: number;
  fo: number;
  ifo: number;
  checkouts: number;
  returns: number;
}

export interface WeekdayRow {
  day: (typeof WEEKDAYS)[number];
  /** how many of this weekday fall in the range */
  days: number;
  checkouts: number;
  returns: number;
  /** different FOs / IFOs per day, added up over those days */
  people: number;
}

export interface WeekRow {
  start: string;
  /** days of the week up to today */
  days: number;
  checkouts: number;
  returns: number;
  /** different FOs / IFOs in the whole week */
  people: number;
}

export interface CityRow {
  city: string;
  /** different FOs / IFOs in the range */
  people: number;
  /** different FOs / IFOs per day, added up over the range */
  personDays: number;
  /** busiest hour by headcount, or -1 */
  peakHour: number;
  peakHeads: number;
  checkouts: number;
  returns: number;
  /** items FOs / IFOs took or returned */
  foItems: number;
}

export interface Headcount {
  days: number;
  hours: HourRow[];
  weekdays: WeekdayRow[];
  weeks: WeekRow[];
  cities: CityRow[];
  people: number;
  fos: number;
  ifos: number;
  personDays: number;
  checkouts: number;
  returns: number;
  peakHour: number;
}

/** The days from `from` to `to` (YYYY-MM-DD, both included). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** 0 = Monday … 6 = Sunday. */
export const weekdayOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

export const mondayOf = (day: string) => addDays(day, -weekdayOf(day));

export function computeHeadcount(input: HeadcountInput): Headcount {
  const { roleOf, cityOf, from, to, today } = input;
  const inRange = (d: string) => d >= from && d <= to;
  const city = (hub: string) => cityOf.get(hub) || hub || "Unknown";
  const rangeDays = daysBetween(from, to);

  // Person presence per (day, hour) and (day, city, hour), from check-outs to and returns by FOs / IFOs.
  type Touch = { day: string; hour: number; city: string; person: string; n: number };
  const touches: Touch[] = [];
  for (const r of input.out) if (roleOf.has(r.to_id)) touches.push({ day: r.day, hour: Number(r.hour), city: city(r.hub), person: r.to_id, n: r.n });
  for (const r of input.back) if (roleOf.has(r.from_id)) touches.push({ day: r.day, hour: Number(r.hour), city: city(r.hub), person: r.from_id, n: r.n });

  const hourSets = Array.from({ length: 24 }, () => new Map<string, Set<string>>()); // hour → day → people
  const daySets = new Map<string, Set<string>>();
  const people = new Set<string>();
  const weekPeople = new Map<string, Set<string>>();
  const cityAcc = new Map<
    string,
    { people: Set<string>; days: Map<string, Set<string>>; hours: Map<string, Set<string>>[]; foItems: number; checkouts: number; returns: number }
  >();
  const cityOfAcc = (c: string) => {
    let a = cityAcc.get(c);
    if (!a) {
      a = { people: new Set(), days: new Map(), hours: Array.from({ length: 24 }, () => new Map()), foItems: 0, checkouts: 0, returns: 0 };
      cityAcc.set(c, a);
    }
    return a;
  };
  const add = (m: Map<string, Set<string>>, k: string, v: string) => {
    let s = m.get(k);
    if (!s) m.set(k, (s = new Set()));
    s.add(v);
  };

  for (const t of touches) {
    if (t.day >= input.weekStarts[0] && t.day <= today) add(weekPeople, mondayOf(t.day), t.person);
    if (!inRange(t.day) || !(t.hour >= 0 && t.hour < 24)) continue;
    add(hourSets[t.hour], t.day, t.person);
    add(daySets, t.day, t.person);
    people.add(t.person);
    const a = cityOfAcc(t.city);
    a.people.add(t.person);
    add(a.days, t.day, t.person);
    add(a.hours[t.hour], t.day, t.person);
    a.foItems += t.n;
  }

  const hours: HourRow[] = Array.from({ length: 24 }, (_, hour) => ({ hour, fo: 0, ifo: 0, checkouts: 0, returns: 0 }));
  for (let h = 0; h < 24; h++) {
    for (const set of hourSets[h].values()) {
      for (const p of set) {
        if (roleOf.get(p) === "ifo") hours[h].ifo++;
        else hours[h].fo++;
      }
    }
  }

  const weekdays: WeekdayRow[] = WEEKDAYS.map((day) => ({ day, days: 0, checkouts: 0, returns: 0, people: 0 }));
  for (const d of rangeDays) {
    const w = weekdays[weekdayOf(d)];
    w.days++;
    w.people += daySets.get(d)?.size ?? 0;
  }

  const weeks: WeekRow[] = input.weekStarts.map((start) => {
    const end = addDays(start, 6) < today ? addDays(start, 6) : today;
    return { start, days: end >= start ? daysBetween(start, end).length : 0, checkouts: 0, returns: 0, people: weekPeople.get(start)?.size ?? 0 };
  });
  const weekAt = new Map(weeks.map((w) => [w.start, w]));

  let checkouts = 0;
  let returns = 0;
  for (const r of input.moves) {
    const isOut = r.action === "check_out";
    if (!isOut && r.action !== "receive") continue;
    const wk = r.day <= today ? weekAt.get(mondayOf(r.day)) : undefined;
    if (wk) {
      if (isOut) wk.checkouts += r.n;
      else wk.returns += r.n;
    }
    if (!inRange(r.day)) continue;
    const h = Number(r.hour);
    const w = weekdays[weekdayOf(r.day)];
    const a = cityOfAcc(city(r.hub));
    if (isOut) {
      checkouts += r.n;
      w.checkouts += r.n;
      a.checkouts += r.n;
      if (h >= 0 && h < 24) hours[h].checkouts += r.n;
    } else {
      returns += r.n;
      w.returns += r.n;
      a.returns += r.n;
      if (h >= 0 && h < 24) hours[h].returns += r.n;
    }
  }

  const peakOf = (heads: number[]) => {
    let best = -1;
    for (let h = 0; h < 24; h++) if (heads[h] > 0 && (best < 0 || heads[h] > heads[best])) best = h;
    return best;
  };
  const sizeSum = (m: Map<string, Set<string>>) => [...m.values()].reduce((s, x) => s + x.size, 0);

  const cities: CityRow[] = [...cityAcc.entries()]
    .map(([name, a]) => {
      const heads = a.hours.map(sizeSum);
      const peakHour = peakOf(heads);
      return {
        city: name,
        people: a.people.size,
        personDays: sizeSum(a.days),
        peakHour,
        peakHeads: peakHour < 0 ? 0 : heads[peakHour],
        checkouts: a.checkouts,
        returns: a.returns,
        foItems: a.foItems,
      };
    })
    .filter((c) => c.people > 0 || c.checkouts + c.returns > 0)
    .sort((x, y) => y.people - x.people || y.checkouts + y.returns - (x.checkouts + x.returns) || x.city.localeCompare(y.city));

  let fos = 0;
  let ifos = 0;
  for (const p of people) {
    if (roleOf.get(p) === "ifo") ifos++;
    else fos++;
  }

  return {
    days: rangeDays.length,
    hours,
    weekdays,
    weeks,
    cities,
    people: people.size,
    fos,
    ifos,
    personDays: sizeSum(daySets),
    checkouts,
    returns,
    peakHour: peakOf(hours.map((h) => h.fo + h.ifo)),
  };
}

/** "9 AM", "12 PM", "11 PM". */
export function hourLabel(h: number): string {
  if (h < 0) return "—";
  const ampm = h < 12 ? "AM" : "PM";
  return `${h % 12 === 0 ? 12 : h % 12} ${ampm}`;
}
