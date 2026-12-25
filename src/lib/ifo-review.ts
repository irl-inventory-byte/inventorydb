import { canManageIfoTrips, type IfoTrip, type PhotoRole } from './ifo-trip';
import type { AppUser, Person } from './schema';
import { getStore } from './store';
import { cache } from 'react';

// Before owner_email, trips stored a display name. Never grant approval on
// a guessed name, a duplicate match or a name supplied by the browser.
export function legacyOwners(users: AppUser[], people: Person[]) {
  const owners = new Map<string, string>();
  for (const u of users.filter(canManageIfoTrips)) {
    const email = u.email.trim().toLowerCase();
    owners.set(email, email);
    const person = people.find(p => u.person_id ? p.person_id === u.person_id : p.linked_user?.toLowerCase() === email);
    if (person?.name) owners.set(person.name, owners.has(person.name) ? '' : email);
  }
  return owners;
}
const lookup = cache(async () => {
  const store = getStore();
  return legacyOwners(...await Promise.all([store.list('users'), store.list('people')]));
});

type Reviewer = { email?: string | null; role: string; viewOnly?: boolean };
export async function reviewRole(user: Reviewer, trip: IfoTrip): Promise<PhotoRole | undefined> {
  if (trip.cancel_at || user.viewOnly || !user.email) return;
  const email = user.email.trim().toLowerCase();
  const owner = trip.owner_email || (await lookup()).get(trip.created_by);
  if (owner === email && canManageIfoTrips(user)) return 'owner';
  if (user.role === 'admin' && owner !== email) return 'admin';
}
