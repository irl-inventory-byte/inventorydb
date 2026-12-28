'use server';

import { revalidatePath } from 'next/cache';
import { requireRole } from '@/lib/authz';
import { reviewRole } from '@/lib/ifo-review';
import { PHOTO_STEPS, TRIP_ITEMS, isOtherKey, type PhotoStep } from '@/lib/ifo-trip';
import { approveTripPhoto, getTrip } from '@/lib/ifo-trip-store';
import { istTimestamp } from '@/lib/time';

export async function verifyPhoto(id: string, key: string, url: string, expectedRole: string) {
  const user = await requireRole();
  const stale = 'This photo or its approvals changed. Refresh before reviewing again.';
  if (typeof id !== 'string' || !/^trip-[a-f0-9]{8}$/.test(id) || typeof key !== 'string' ||
      typeof url !== 'string' || !url || url.length > 256) return stale;
  const checkin = PHOTO_STEPS.includes(key as PhotoStep);
  if (!checkin && !TRIP_ITEMS.some(([k]) => k === key) && !isOtherKey(key)) return stale;
  if (!user.email || user.viewOnly) return 'You cannot approve this photo.';
  try {
    const trip = await getTrip(id);
    if (!trip || trip.cancel_at) return stale;
    const role = await reviewRole(user, trip);
    if (!role || (role === 'finalOwner' ? 'owner' : role) !== expectedRole) return 'You cannot approve this photo.';
    const current = checkin ? trip.checkins[key as PhotoStep]?.photo : trip.photos[key]?.url;
    if (url !== current) return stale;
    const email = user.email.trim().toLowerCase();
    if (!await approveTripPhoto(trip, key, checkin, url, role, {email, name: user.name || email, at: istTimestamp()})) return stale;
    console.info({event:'ifo_photo_approved', trip:id, key, role});
  } catch {
    console.error({event:'ifo_photo_approval_failed', trip:id, key});
    return 'Could not save the approval. Refresh and try again.';
  }
  for (const path of ['/ifo-trip', '/ifo-trips', '/ifo-trips/arrivals']) revalidatePath(path);
  return '';
}
