import type { QcBooking } from '@/lib/schema';
import { filterBookings, REPEAT_LATE_MIN, trackerStats, isLateFo, kitCounts, measuredStart, minutesBetween, rigList } from '@/lib/qc-tracker';
import { istDay } from '@/lib/time';
import { durationMinutes as minuteSeconds } from '@/lib/duration';
import type { EquipmentDay } from './EquipmentTable';

export type AnalyticsFilter = {from:string; to:string; hub:string; ops:string; fo:string; period?:string};
export const analyticsTeams = ['FO', 'Ops', 'QC', 'IM'];
const daysAgo = (today:string,n:number) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0,10);
export function groupBy(rows: QcBooking[], key: (b: QcBooking) => string): [string, QcBooking[]][] {
  const m = new Map<string, QcBooking[]>();
  for (const b of rows) {
    const k = key(b) || "—";
    const group = m.get(k) ?? [];
    group.push(b);
    m.set(k, group);
  }
  return [...m].sort((a, c) => c[1].length - a[1].length || a[0].localeCompare(c[0]));
}

function officerFilter({fo,ops}:AnalyticsFilter) {
  const query = fo.trim().toLowerCase();
  const phone = /^[+\d\s-]+$/.test(query) ? query.replace(/\D/g, '') : '';
  return (b:QcBooking) => (!ops || b.created_by_name === ops) && (!query ||
    `${b.fo_name} ${b.fo_phone || ''}`.toLowerCase().includes(query) ||
    (!!phone && (b.fo_phone || '').replace(/\D/g, '').includes(phone)));
}

export function matchingBookings(rows:QcBooking[], filters:AnalyticsFilter) {
  const {from,to,hub} = filters;
  return filterBookings(rows,{from,to,hub}).filter(officerFilter(filters));
}

export function analyticsData(rows:QcBooking[], filters:AnalyticsFilter, now:number) {
  const {hub} = filters;
  const today = istDay(now);
  const pick = (list:QcBooking[]) => list.filter(officerFilter(filters));
  const shown = matchingBookings(rows,filters);
  const st = trackerStats(shown, now);
  const live = shown.filter((b) => !b.cancel_at);

  // Late FOs: reported after their reporting time; "beyond grace" is the usual late-FO rule.
  const lateRows = live
    .filter((b) => b.reported_at && minutesBetween(b.report_at, b.reported_at) > 0)
    .map((b) => ({ b, delay: minutesBetween(b.report_at, b.reported_at) }))
    .sort((x, y) => y.delay - x.delay);
  const beyond = st.lateFos;

  // Flagged FOs: late (beyond grace) REPEAT_LATE_MIN+ times in the last 7 days, whatever the dates above.
  const week = pick(filterBookings(rows, { from: daysAgo(today, 6), to: today, hub })).filter((b) => !b.cancel_at && isLateFo(b));
  const flagged = [...groupBy(week, (b) => b.fo_id || b.fo_name)]
    .filter(([, list]) => list.length >= REPEAT_LATE_MIN)
    .map(([, list]) => {
      const opsCount = new Map<string, number>();
      for (const b of list) opsCount.set(b.created_by_name, (opsCount.get(b.created_by_name) ?? 0) + 1);
      return {
        name: list[0].fo_name,
        times: list.length,
        avg: list.reduce((n, b) => n + minutesBetween(b.report_at, b.reported_at), 0) / list.length,
        ops: [...opsCount].sort((x, y) => y[1] - x[1])[0]?.[0] || "—",
      };
    })
    .sort((x, y) => y.times - x.times || y.avg - x.avg);

  return {shown, st, live, lateRows, beyond, flagged, equipmentRows:pick(rows.filter(b => !b.cancel_at && (!hub || b.hub === hub)))};
}

/** Slower than these counts as "not following the process". */
export const SLOW = { handoverToIssued: 30, foWait: 30, preCheck: 15 };

const t = (v: string) => (v ? Date.parse(v) : NaN);
const gap = (a: string, b: string) => (a && b ? minutesBetween(a, b) : NaN);
const ok = (v: number) => Number.isFinite(v) && v >= 0;
const avg = (vals: number[]) => {
  const v = vals.filter(ok);
  return v.length ? v.reduce((n, x) => n + x, 0) / v.length : null;
};
const IST_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false });

type Violation = { at: string; team: string; person: string; what: string; fo: string };

function violationsOf(live: QcBooking[]): Violation[] {
  const out: Violation[] = [];
  for (const b of live) {
    const day = b.report_at;
    if (b.late_booking === "yes") out.push({ at: day, team: "Ops", person: b.created_by_name || "—", what: "Booked after the Ops deadline (late allocation)", fo: b.fo_name });
    if (isLateFo(b)) out.push({ at: day, team: "FO", person: b.fo_name, what: `Reported ${minuteSeconds(minutesBetween(b.report_at, b.reported_at))} late (Ops: ${b.created_by_name || "—"})`, fo: b.fo_name });
    const qcLate = gap(b.report_at, b.ready_at);
    if (qcLate > 0) out.push({ at: day, team: "QC", person: b.ready_by || b.prep_by || "—", what: `Rigs ready ${minuteSeconds(qcLate)} after the FO reporting time`, fo: b.fo_name });
    const hi = gap(measuredStart(b), b.issued_at);
    if (hi > SLOW.handoverToIssued) out.push({ at: day, team: "IM", person: b.issued_by || b.hand_by || "—", what: `Handover to issue took ${minuteSeconds(hi)}`, fo: b.fo_name });
    const wait = gap(b.reported_at, b.issued_at);
    if (wait > SLOW.foWait) out.push({ at: day, team: "IM", person: b.issued_by || b.hand_by || "—", what: `FO waited ${minuteSeconds(wait)} from reporting to issue`, fo: b.fo_name });
    const pre = gap(b.issued_at, b.exit_at);
    if (pre > SLOW.preCheck) out.push({ at: day, team: "IM", person: b.exit_by || b.issued_by || "—", what: `FO pre-check took ${minuteSeconds(pre)}`, fo: b.fo_name });
  }
  return out.sort((a, c) => t(c.at) - t(a.at));
}

const mostOf = (list: string[]) => {
  const m = new Map<string, number>();
  for (const v of list) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m].sort((a, c) => c[1] - a[1])[0]?.[0] ?? "—";
};

export function analyticsDetails(live:QcBooking[],team:string,equipmentRows = live) {
  // Count booked rigs, but measure each late arrival's delay only once.
  const totalRigs = (rows: QcBooking[]) => rows.reduce((sum, b) => sum + (Number(b.rigs) || 0), 0);
  const byFo = new Map<string, QcBooking[]>();
  for (const b of live) byFo.set(b.fo_id || b.fo_name, [...(byFo.get(b.fo_id || b.fo_name) ?? []), b]);
  const repeat = [...byFo.values()]
    .map((list) => {
      const late = list.filter(isLateFo);
      const delays = late.map((b) => minutesBetween(b.report_at, b.reported_at));
      const rigs = totalRigs(list);
      const lateRigs = totalRigs(late);
      return {
        name: list[0].fo_name, ops: mostOf(list.map((b) => b.created_by_name)), rigs, lateRigs,
        rate: rigs ? Math.round((lateRigs / rigs) * 100) : null, avg: avg(delays), worst: delays.length ? Math.max(...delays) : null,
      };
    })
    .filter((r) => r.worst !== null)
    .sort((a, c) => c.lateRigs - a.lateRigs || (c.rate ?? 0) - (a.rate ?? 0));

  // Who is not following the process.
  const allV = violationsOf(live);
  const vShown = team ? allV.filter((v) => v.team === team) : allV;
  const vCount = new Map<string, number>();
  for (const v of allV) if (v.team !== "FO") vCount.set(`${v.team}|${v.person}`, (vCount.get(`${v.team}|${v.person}`) ?? 0) + 1);
  const most = [...vCount].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k, n]) => `${k.replace("|", " ")} (${n})`).join(", ");

  // Peak hours: by the hour the FO reported, average wait reported → issued.
  const hours = new Map<string, number[]>();
  for (const b of live) {
    if (!Number.isFinite(t(b.reported_at))) continue;
    const h = IST_HOUR.format(new Date(t(b.reported_at))).replace("24", "00");
    const samples = hours.get(h) ?? [];
    samples.push(gap(b.reported_at, b.issued_at));
    hours.set(h, samples);
  }
  const peak = [...hours].sort(([a], [b]) => a.localeCompare(b)).map(([h, waits]) => {
    const valid = waits.filter(ok);
    return {
      label: `${h}:00`, detail: `${valid.length}/${waits.length} timed`,
      value: valid.length ? valid.reduce((sum, v) => sum + v, 0) / valid.length : null,
    };
  });

  // Late allocations (after the Ops deadline).
  const lateAlloc = live.filter((b) => b.late_booking === "yes").sort((a, c) => t(c.created_at) - t(a.created_at));
  const byOps = new Map<string, { total: number; late: number }>();
  for (const b of live) {
    const o = byOps.get(b.created_by_name || "—") ?? { total: 0, late: 0 };
    o.total++;
    if (b.late_booking === "yes") o.late++;
    byOps.set(b.created_by_name || "—", o);
  }
  const opsRows = [...byOps].filter(([, o]) => o.late > 0).sort((a, c) => c[1].late - a[1].late);

  // IM times.
  const hiVals = live.map((b) => gap(measuredStart(b), b.issued_at)).filter(ok);
  const icVals = live.map((b) => gap(b.issued_at, b.exit_at)).filter(ok);
  // Keep fractional minutes until display so individual waits aren't rounded before averaging.
  const mean = (v: number[]) => v.length ? v.reduce((sum, n) => sum + n, 0) / v.length : null;
  const stat = (v: number[]) => ({ avg: mean(v), min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null, n: v.length });
  const imMetrics: [string, ReturnType<typeof stat>][] = [
    ["Handover starts → Assets issued to FO", stat(hiVals)],
    ["Assets issued to FO → FO clear out", stat(icVals)],
  ];
  const imPeople = new Map<string, { hi: number[]; ic: number[] }>();
  const imAdd = (name: string, k: "hi" | "ic", v: number) => {
    if (!name || !ok(v)) return;
    const p = imPeople.get(name) ?? { hi: [], ic: [] };
    p[k].push(v);
    imPeople.set(name, p);
  };
  for (const b of live) {
    imAdd(b.issued_by || b.hand_by, "hi", gap(measuredStart(b), b.issued_at));
    imAdd(b.exit_by, "ic", gap(b.issued_at, b.exit_at));
  }
  const imRows = [...imPeople].sort((a, c) => c[1].hi.length + c[1].ic.length - a[1].hi.length - a[1].ic.length);
  const tickets = live
    .filter((b) => b.issued_at)
    .map((b) => {
      const hi = gap(measuredStart(b), b.issued_at), ic = gap(b.issued_at, b.exit_at);
      return { b, hi: ok(hi) ? hi : null, ic: ok(ic) ? ic : null };
    })
    .sort((a, c) => (c.hi ?? -1) - (a.hi ?? -1));

  // Equipment: planned (booked) vs issued.
  // Aggregate before sending to the browser so equipment can use its own date range.
  const days: Record<string, EquipmentDay> = {};
  for (const b of equipmentRows) {
    const at = t(b.report_at);
    if (!Number.isFinite(at) || b.cancel_at) continue;
    const counts = [Number(b.rigs) || 0, ...kitCounts(b)];
    const day = days[istDay(at)] ??= {planned:counts.map(()=>0), issued:counts.map(()=>0)};
    counts.forEach((count,i) => {
      day.planned[i] += count;
      if (b.issued_at) day.issued[i] += i === 0 ? rigList(b).length || count : count;
    });
  }

  return {repeat,vShown,most,peak,lateAlloc,opsRows,imMetrics,imRows,mean,tickets,days};
}
