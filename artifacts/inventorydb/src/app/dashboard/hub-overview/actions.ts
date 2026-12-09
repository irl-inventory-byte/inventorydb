"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import { istTimestamp } from "@/lib/time";
import {
  HUB_ROOMS,
  MAX_PHOTOS_PER_ROOM,
  MAX_PHOTOS_PER_UPLOAD,
  MAX_PHOTO_CHARS,
  canUploadTo,
  uploadCities,
} from "@/lib/hub-photos";

const PAGE = "/dashboard/hub-overview";

function back(city: string, q: Record<string, string>): never {
  redirect(`${PAGE}?${new URLSearchParams({ city, ...q })}#photos`);
}

/** IM (own city) or admin (any city) adds photos of one room. */
export async function uploadHubPhotos(formData: FormData) {
  const user = await requireRole("admin", "im");
  const city = String(formData.get("city") ?? "").trim().slice(0, 100);
  const room = String(formData.get("room") ?? "").trim();
  const photos = formData.getAll("photo").map(String).filter(Boolean);

  const store = getStore();
  const [hubs, people, existing] = await Promise.all([store.list("hubs"), store.list("people"), store.list("hub_photos")]);
  if (!city) back(city, { error: "Choose a city." });
  if (!canUploadTo(uploadCities(user, hubs, people), city)) back(city, { error: "You can only add photos for your own hub's city." });
  if (!(HUB_ROOMS as readonly string[]).includes(room)) back(city, { error: "Choose which room the photos are of." });
  if (!photos.length) back(city, { error: "Choose at least one photo." });
  if (photos.length > MAX_PHOTOS_PER_UPLOAD) back(city, { error: `Add at most ${MAX_PHOTOS_PER_UPLOAD} photos at a time.` });
  if (photos.some((p) => !p.startsWith("data:image/jpeg;base64,") || p.length > MAX_PHOTO_CHARS)) {
    back(city, { error: "A photo could not be saved. Choose it again." });
  }
  const already = existing.filter((p) => p.city.toLowerCase() === city.toLowerCase() && p.room === room).length;
  if (already + photos.length > MAX_PHOTOS_PER_ROOM) {
    back(city, { error: `${room} can have at most ${MAX_PHOTOS_PER_ROOM} photos. Remove some first.` });
  }

  const now = istTimestamp();
  const name = displayName(people, user.personId ?? "") || user.name || user.email || "";
  await store.appendRows(
    "hub_photos",
    photos.map((photo) => ({
      photo_id: `hp-${randomUUID().slice(0, 12)}`,
      city,
      room,
      photo,
      recorded_at: now,
      recorded_by: (user.email ?? "").toLowerCase(),
      recorded_by_name: name,
    })),
  );
  revalidatePath(PAGE);
  back(city, { added: String(photos.length) });
}

/** IM (own city) or admin removes one photo. */
export async function deleteHubPhoto(formData: FormData) {
  const user = await requireRole("admin", "im");
  const id = String(formData.get("id") ?? "").trim();
  const store = getStore();
  const [hubs, people, photos] = await Promise.all([store.list("hubs"), store.list("people"), store.list("hub_photos")]);
  const photo = photos.find((p) => p.photo_id === id);
  if (!photo) back(String(formData.get("city") ?? ""), { error: "That photo was already removed." });
  if (!canUploadTo(uploadCities(user, hubs, people), photo.city)) back(photo.city, { error: "You can only remove photos for your own hub's city." });
  await store.deleteRow("hub_photos", id);
  revalidatePath(PAGE);
  back(photo.city, { removed: "1" });
}
