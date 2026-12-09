"use client";

import { useState } from "react";
import { uploadHubPhotos } from "./actions";
import s from "./hub-overview.module.css";

/** Keep in step with MAX_PHOTO_CHARS / MAX_PHOTOS_PER_UPLOAD in lib/hub-photos.ts. */
const MAX_CHARS = 250_000;
const MAX_FILES = 8;

/** Shrink a photo in the browser to a JPEG data: URL under MAX_CHARS. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, fail) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => fail(new Error("not an image"));
      i.src = url;
    });
    for (const side of [1400, 1100, 900, 700, 500]) {
      const scale = Math.min(1, side / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const q of [0.8, 0.65, 0.5]) {
        const data = canvas.toDataURL("image/jpeg", q);
        if (data.length <= MAX_CHARS) return data;
      }
    }
    throw new Error("too big");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function PhotoUpload({ city, rooms }: { city: string; rooms: readonly string[] }) {
  const [photos, setPhotos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const onFiles = async (files: FileList | null) => {
    setError("");
    setPhotos([]);
    const list = [...(files ?? [])];
    if (!list.length) return;
    if (list.length > MAX_FILES) {
      setError(`Choose at most ${MAX_FILES} photos at a time.`);
      return;
    }
    setBusy(true);
    try {
      setPhotos(await Promise.all(list.map(shrink)));
    } catch {
      setError("One of these photos could not be used. Choose again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form action={uploadHubPhotos} onSubmit={() => setSaving(true)} className={s.upload}>
      <input type="hidden" name="city" value={city} />
      {photos.map((p, i) => (
        <input key={i} type="hidden" name="photo" value={p} />
      ))}
      <strong>Add photos for {city}</strong>
      <label>
        Room{" "}
        <select name="room" required defaultValue="">
          <option value="" disabled>
            Choose a room
          </option>
          {rooms.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <input type="file" accept="image/*" multiple onChange={(e) => onFiles(e.target.files)} aria-label="Photos" />
      {busy && <span className={s.empty}>Preparing photos…</span>}
      {error && (
        <span role="alert" style={{ color: "var(--critical)" }}>
          {error}
        </span>
      )}
      {photos.length > 0 && (
        <div className={s.previews}>
          {photos.map((p, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={i} src={p} alt={`Photo ${i + 1} to upload`} />
          ))}
        </div>
      )}
      <button type="submit" className={s.button} disabled={busy || saving || !photos.length}>
        {saving ? "Uploading…" : `Upload ${photos.length || ""} photo${photos.length === 1 ? "" : "s"}`}
      </button>
    </form>
  );
}
