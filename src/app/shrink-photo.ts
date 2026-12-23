"use client";

/**
 * Makes a phone camera photo small enough to upload over mobile data: longest side at most `maxSide`
 * pixels, saved as JPEG (a 5–12 MB camera photo becomes roughly 200–500 KB). Full-size photos often
 * failed to upload on a weak connection (the upload was cut off part way; user 2026-12-23, IFO trips).
 * Returns the original file if the browser can't read it (some HEIC photos) or it is already small.
 */
export async function shrinkPhoto(file: File, maxSide = 1600, quality = 0.8): Promise<File> {
  if (!file.type.startsWith("image/") || file.size < 400 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  }
}

/** Replaces the file picked in `input` with its shrunk copy. */
export async function shrinkInputPhoto(input: HTMLInputElement): Promise<void> {
  const file = input.files?.[0];
  if (!file) return;
  const small = await shrinkPhoto(file);
  if (small === file) return;
  const dt = new DataTransfer();
  dt.items.add(small);
  input.files = dt.files;
}
