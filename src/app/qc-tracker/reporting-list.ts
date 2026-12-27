import type { Hub, QcBooking } from '@/lib/schema';
import { businessOf, imPreparesFor, isOpen, needsQc } from '@/lib/qc-tracker';

export function reportingList(team: 'qc' | 'im', rows: QcBooking[], hubs: Hub[], now: number) {
  const byIm = imPreparesFor(hubs);
  const names = new Map(hubs.map(h => [h.hub_id, h.name]));
  // Include a short lookahead so the browser can open the alert between queue updates.
  const visits = rows.filter(b => isOpen(b) && !b.issue_batch && !b.reported_at &&
    (team === 'im' || (needsQc(b) && !byIm(b))))
    .map(b => ({ b, at: Date.parse(b.report_at) }))
    .filter(({at}) => at > now && at <= now + 32 * 60_000)
    .sort((a,b) => a.at - b.at)
    .map(({b,at}) => ({ key: `${b.booking_id}:${at}`, at, name: b.fo_name, business: businessOf(b),
      hub: names.get(b.hub) || b.hub, rigs: Number(b.rigs) || 0, ready: !!b.ready_at }));
  return {now, visits};
}
