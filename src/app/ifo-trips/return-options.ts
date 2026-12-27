import { destinationMatches } from '@/lib/ifo-cities';
import type { IfoTrip } from '@/lib/ifo-trip';

// Evaluate the latest movement across cities before scoping to the IM's hub.
// Otherwise an older arrival could send an IFO back along the wrong route.
export function returnOptions(trips: IfoTrip[], city: string) {
  if (!city) return [];
  const reserved = new Set<string>();
  const latest = new Map<string, {trip: IfoTrip; at: number}>();
  for (const trip of trips) {
    if (trip.cancel_at || !trip.ifo_id) continue;
    if (trip.return_of) reserved.add(trip.return_of);
    const at = Date.parse(trip.checkins.arrived?.at || trip.checkins.left_hub?.at || '');
    if (Number.isFinite(at) && at > (latest.get(trip.ifo_id)?.at ?? 0)) latest.set(trip.ifo_id, {trip, at});
  }
  return Array.from(latest.values(), entry => entry.trip)
    .filter(tr => tr.checkins.arrived && !tr.return_of && !reserved.has(tr.trip_id) && destinationMatches(city, tr.to_city))
    .sort((a,b) => a.ifo_name.localeCompare(b.ifo_name));
}
