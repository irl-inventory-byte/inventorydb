'use server';

import { revalidatePath } from 'next/cache';
import { requireRole } from '@/lib/authz';
import { reviewRole } from '@/lib/ifo-review';
import { canRejectIfoPhoto, PHOTO_STEPS, TRIP_ITEMS, isOtherKey, type PhotoStep } from '@/lib/ifo-trip';
import { approveTripPhoto, rejectTripPhoto, getTrip } from '@/lib/ifo-trip-store';
import { istTimestamp } from '@/lib/time';

export async function verifyPhoto(id: string, key: string, url: string, expectedRole: string) {
  return decidePhoto(id, key, url, expectedRole);
}

export async function rejectPhoto(id: string, key: string, url: string, reason: string) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500 || reason.includes('\0'))
    return 'Enter a rejection reason (up to 500 characters).';
  return decidePhoto(id, key, url, 'owner', reason.trim());
}

async function decidePhoto(id: string, key: string, url: string, expectedRole: string, reason?: string) {
  const user = await requireRole();
  if (reason && !canRejectIfoPhoto(user)) return 'You cannot reject this photo.';
  const stale = 'This photo or its review changed. Refresh before reviewing again.';
  if (typeof id !== 'string' || !/^trip-[a-f0-9]{8}$/.test(id) || typeof key !== 'string' ||
      typeof url !== 'string' || !url || url.length > 256) return stale;
  const checkin = PHOTO_STEPS.includes(key as PhotoStep) || /^stop_[1-9][0-9]{0,5}$/.test(key);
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
    const stamp = {email, name: user.name || email, at: istTimestamp()};
    const saved = reason
      ? await rejectTripPhoto(trip, key, checkin, url, {...stamp, reason})
      : await approveTripPhoto(trip, key, checkin, url, role, stamp);
    if (!saved) return stale;
    console.info({event:reason ? 'ifo_photo_rejected' : 'ifo_photo_approved', trip:id, key, role});
  } catch {
    console.error({event:'ifo_photo_review_failed', trip:id, key});
    return 'Could not save the photo review. Refresh and try again.';
  }
  for (const path of ['/ifo-trip', '/ifo-trips', '/ifo-trips/arrivals']) revalidatePath(path);
  return '';
}
