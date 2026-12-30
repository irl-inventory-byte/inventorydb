import type { Hub, Person, QcBooking } from '@/lib/schema';
import { replacementNeeded } from '@/lib/rig-replacement';
import { formatIst, istDay } from '@/lib/time';
import { businessOf, preparationOrder, imPreparesFor, isOpen, needsQc } from '@/lib/qc-tracker';

export function reportingList(team: 'qc' | 'im', rows: QcBooking[], hubs: Hub[], now: number, people: Person[]) {
  const officers = new Map(people.filter(p => p.person_id && (p.role === 'fo' || p.role === 'ifo')).map(p => [p.person_id, p]));
  const byIm = imPreparesFor(hubs);
  const names = new Map(hubs.map(h => [h.hub_id, h.name]));
  // Include a short lookahead so the browser can open the alert between queue updates.
  const visits = rows.filter(b => isOpen(b) && !b.issue_batch && !b.reported_at &&
    (team === 'im' || (needsQc(b) && !byIm(b))))
    .map(b => ({ b, at: Date.parse(b.report_at) }))
    .filter(({at}) => at > now && at <= now + 32 * 60_000)
    .sort((a,b) => a.at - b.at)
    .map(({b,at}) => ({ key: `${b.booking_id}:${at}`, at, name: b.fo_name, business: businessOf(b),
      email: officers.get(b.fo_id)?.linked_user?.trim() || '',
      phone: officers.get(b.fo_id)?.mobile?.trim() || b.fo_phone?.trim() || '',
      hub: names.get(b.hub) || b.hub, rigs: Number(b.rigs) || 0, ready: !!b.ready_at }));
  // Keep alerts live even when an open form pauses full queue refreshes.
  const replacements = rows.filter(replacementNeeded).sort(preparationOrder).map(b => {
    const move = replacementNeeded(b)!;
    return {id:b.booking_id, name:b.fo_name, reported:formatIst(b.reported_at), day:istDay(Date.parse(b.report_at)),
      owner:byIm(b) ? 'IM' : 'QC', hub:names.get(b.hub) || b.hub, business:businessOf(b),
      rig:move.rig, recipient:move.name, missing:move.missing};
  });
  return {now, visits, replacements};
}
