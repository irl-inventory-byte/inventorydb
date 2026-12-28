import { measuredStart, minutesBetween, needsQc } from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";

function summary(samples: number[]) {
  const values = samples.filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const n = values.length;
  if (!n) return { count: 0, average: null, median: null, p90: null };
  return {
    count: n,
    average: values.reduce((sum, v) => sum + v, 0) / n,
    median: (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2,
    p90: values[Math.ceil(n * 0.9) - 1],
  };
}

// Stages overlap and have different sample sizes. Measure each interval directly.
export function cycleTimes(rows: QcBooking[]) {
  const live = rows.filter(b => !b.cancel_at);
  const rigs = live.filter(needsQc);
  const gap = (a: string, b: string) => a && b ? minutesBetween(a, b) : NaN;
  const wait = rigs.map(b => Math.max(0, gap(b.reported_at, b.ready_at)));
  return {
    total: live.length,
    late: live.filter(b => b.late_booking === 'yes').length,
    lead: summary(live.map(b => gap(b.created_at, b.report_at))),
    prep: summary(rigs.map(b => gap(b.prep_at, b.ready_at))),
    wait: summary(wait),
    readyOnArrival: wait.filter(v => v === 0).length,
    checkout: summary(live.map(b => gap(b.reported_at, b.issued_at))),
    pickup: summary(live.map(b => gap(b.reported_at, measuredStart(b)))),
    issue: summary(live.map(b => gap(measuredStart(b), b.issued_at))),
    clear: summary(live.map(b => gap(b.issued_at, b.exit_at))),
  };
}
