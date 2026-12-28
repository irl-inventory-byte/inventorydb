import type { QcBooking } from './schema';
import { isOpen, rigList } from './qc-tracker';

// Both tickets retain the move in their audit text. Only an outgoing move
// creates a shortage alert, never a partially filled receiving ticket.
export function outgoingMove(b: QcBooking) {
  const source = ` (${b.booking_id}) → `;
  for (const line of (b.edit_reason || '').split('\n')) {
    const rig = /^Reassigned (IC-\d+): /.exec(line)?.[1];
    const pos = line.indexOf(source);
    if (!rig || pos < 0) continue;
    const destination = line.slice(pos + source.length);
    const end = destination.indexOf(') by ');
    const start = destination.lastIndexOf(' (', end);
    if (start > 0 && end > start) return {rig, name:destination.slice(0,start), audit:line};
  }
}

export function replacementNeeded(b: QcBooking) {
  if (!b.reported_at || !isOpen(b) || b.issue_batch || b.ready_at) return;
  const missing = Number(b.rigs) - rigList(b).length;
  const move = missing > 0 && outgoingMove(b);
  if (move) return {...move,missing};
}
