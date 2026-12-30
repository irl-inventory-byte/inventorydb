import type { QcBooking } from "@/lib/schema";
import { stageOf, isLateFo, minutesBetween, LATE_FO_GRACE_MIN, NO_SHOW_AFTER_H } from "@/lib/qc-tracker";
import { bookingCityKey } from "@/lib/booking-sheet";
import { istDay, formatIst } from "@/lib/time";
import { previousRange, selectedPeriod } from "./analytics-period";
import { matchingBookings, type AnalyticsFilter } from "./analytics-data";

type Place = { hub_id: string; name: string; city?: string };
export type Status = "completed" | "no_show" | "cancelled" | "open" | "leave";

// Project only lifecycle fields relevant to the comparison, without changing shared store rows.
// In particular, yesterday's midnight auto-cancellations hadn't happened at this time yesterday.
function atCutoff(b: QcBooking, cutoff: number) {
  const known = (v: string) => (Date.parse(v) <= cutoff ? v : "");
  return {
    ...b,
    cancel_at: known(b.cancel_at),
    reported_at: known(b.reported_at),
    hand_at: known(b.hand_at),
    issued_at: known(b.issued_at),
    exit_at: known(b.exit_at),
    leave_at: known(b.leave_at),
  };
}

function describe(b: QcBooking, now: number) {
  const stage = stageOf(b, now);
  const status: Status =
    stage === "cleared"
      ? "completed"
      : stage === "cancelled" || stage === "no_show" || stage === "leave"
        ? stage
        : "open";
  const lateBooking = !b.cancel_at && b.late_booking === "yes";
  const lateFo = !b.cancel_at && isLateFo(b);
  return { status, lateBooking, lateFo, late: lateBooking || lateFo };
}

type Flags = ReturnType<typeof describe>;
export type MetricKey = "completed" | "no_show" | "cancelled" | "late";
function count(flags: Flags[]) {
  const totals = {
    total: flags.length,
    completed: 0,
    no_show: 0,
    cancelled: 0,
    open: 0,
    leave: 0,
    late: 0,
    lateBooking: 0,
    lateFo: 0,
    both: 0,
  };
  for (const f of flags) {
    totals[f.status]++;
    if (f.late) totals.late++;
    if (f.lateBooking) totals.lateBooking++;
    if (f.lateFo) totals.lateFo++;
    if (f.lateBooking && f.lateFo) totals.both++;
  }
  return totals;
}

function cityRates(list: { city: string; status: Status }[]) {
  const cities = new Map<string, { total: number; done: number }>();
  for (const row of list) {
    const entry = cities.get(row.city) ?? { total: 0, done: 0 };
    entry.total++;
    if (row.status === "completed") entry.done++;
    cities.set(row.city, entry);
  }
  return cities;
}

export function ticketOverview(
  rows: QcBooking[],
  shown: QcBooking[],
  hubs: Place[],
  filters: AnalyticsFilter,
  now: number,
) {
  const { from, to, hub, fo, ops } = filters;
  const today = istDay(now);
  const preset = selectedPeriod(from, to, today, filters.period);
  const previous = previousRange(from, to, preset);
  const partial = to === today;
  const cutoff = partial ? now - (Date.parse(to) - Date.parse(previous.to)) : now;
  const hubNames = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const cityNames = new Map<string, string>();
  const hubCities = new Map(
    hubs.map((h) => {
      const label = h.city?.trim() || h.name.trim() || h.hub_id;
      const key = bookingCityKey(label) || label;
      if (!cityNames.has(key)) cityNames.set(key, label);
      return [h.hub_id, cityNames.get(key)!];
    }),
  );
  const city = (b: QcBooking) => hubCities.get(b.hub) || b.hub || "Unknown";
  const prior = matchingBookings(rows, { ...filters, ...previous })
    .filter((b) => !partial || !(Date.parse(b.created_at) > cutoff))
    .map((b) => ({ city: city(b), ...describe(partial ? atCutoff(b, cutoff) : b, cutoff) }));
  const tickets = shown.map((b) => {
    const flags = describe(b, now);
    return {
      ...flags,
      city: city(b),
      id: b.booking_id,
      fo: b.fo_name,
      phone: b.fo_phone,
      hub: hubNames.get(b.hub) || b.hub,
      ops: b.created_by_name,
      rigs: Number(b.rigs) || 0,
      sched: b.report_at,
      arrivedAt: b.reported_at,
      foDelay: flags.lateFo ? minutesBetween(b.report_at, b.reported_at) : 0,
    };
  });
  const previousCities = cityRates(prior);
  const cities = [...cityRates(tickets)]
    .map(([name, c]) => {
      const p = previousCities.get(name);
      return { name, ...c, value: (100 * c.done) / c.total, before: p ? (100 * p.done) / p.total : null };
    })
    .sort((a, b) => b.value - a.value || b.total - a.total || a.name.localeCompare(b.name));
  const location = hub ? hubNames.get(hub) || hub : "";
  const scope = [location || "All locations", ops ? `Ops: ${ops}` : "All Ops", fo && `FO: ${fo}`]
    .filter(Boolean)
    .join(" · ");
  return {
    tickets,
    cities,
    location,
    scope,
    preset,
    from,
    to,
    previous,
    cutoff: partial ? formatIst(new Date(cutoff).toISOString()) : "",
    current: count(tickets),
    prior: count(prior),
    grace: LATE_FO_GRACE_MIN,
    noShowHours: NO_SHOW_AFTER_H,
  };
}
export type Overview = ReturnType<typeof ticketOverview>;
