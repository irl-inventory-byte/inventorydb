"use client";

import { useEffect, useRef, useState } from "react";

/** Same limits as src/lib/report-files.ts (checked again on the server). */
const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?|avif)$/i;

const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isImage = (f: File) => f.type !== "image/svg+xml" && (f.type.startsWith("image/") || IMAGE_EXT.test(f.name));
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

type Picked = { key: string; file: File; preview: string };

/**
 * Photo (any format: PNG, JPG, HEIC, WebP…) and PDF picker for the Lost / Broken / Retired scan forms.
 * Files are sent as they are (no shrinking) through a hidden file input named "file", kept in step
 * with the list so several picks add up. Reports how many files are attached through onCount.
 */
export default function ProofFiles({ required, onCount }: { required?: boolean; onCount?: (n: number) => void }) {
  const [files, setFiles] = useState<Picked[]>([]);
  const [error, setError] = useState("");
  const hidden = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hidden.current) {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f.file);
      hidden.current.files = dt.files;
    }
    onCount?.(files.length);
  }, [files, onCount]);

  useEffect(() => () => files.forEach((f) => f.preview && URL.revokeObjectURL(f.preview)), []); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (list: FileList | null) => {
    setError("");
    const picked = Array.from(list ?? []);
    const problems: string[] = [];
    const next = [...files];
    let total = next.reduce((n, f) => n + f.file.size, 0);
    for (const file of picked) {
      if (!isPdf(file) && !isImage(file)) problems.push(`${file.name} (not a photo or PDF)`);
      else if (file.size > MAX_FILE_BYTES) problems.push(`${file.name} (${mb(file.size)}, over 10 MB)`);
      else if (next.length >= MAX_FILES) problems.push(`${file.name} (only ${MAX_FILES} files allowed)`);
      else if (total + file.size > MAX_TOTAL_BYTES) problems.push(`${file.name} (all files together must be under 20 MB)`);
      else {
        total += file.size;
        const showable = isImage(file) && !/\.(heic|heif|tiff?)$/i.test(file.name);
        next.push({ key: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`, file, preview: showable ? URL.createObjectURL(file) : "" });
      }
    }
    setFiles(next);
    if (problems.length) setError(`Not added: ${problems.join(", ")}.`);
  };

  const remove = (key: string) =>
    setFiles((prev) => {
      const gone = prev.find((f) => f.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return prev.filter((f) => f.key !== key);
    });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <label htmlFor="proof-file-pick" style={{ fontSize: "0.72rem", color: "var(--muted-text)" }}>
        Photos or PDFs{required ? " *" : " (optional)"} ({files.length}/{MAX_FILES})
      </label>
      <input
        id="proof-file-pick"
        type="file"
        multiple
        accept="image/*,.png,.jpg,.jpeg,.gif,.webp,.heic,.heif,.bmp,.tif,.tiff,.avif,.pdf,application/pdf"
        disabled={files.length >= MAX_FILES}
        onChange={(e) => {
          add(e.target.files);
          e.target.value = ""; // so the same file, or another batch, can be picked again
        }}
        style={{ fontSize: "0.85rem" }}
      />
      <input ref={hidden} type="file" name="file" multiple hidden tabIndex={-1} aria-hidden="true" />
      {error && <p style={{ margin: 0, fontSize: "0.8rem", color: "var(--error-text)" }}>{error}</p>}
      {files.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
          {files.map((f) => (
            <div key={f.key} style={{ position: "relative" }} title={`${f.file.name} · ${mb(f.file.size)}`}>
              {f.preview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={f.preview} alt={f.file.name} style={{ width: 80, height: 80, objectFit: "cover", borderRadius: 8, border: "1px solid var(--edge)" }} />
              ) : (
                <div style={{ display: "flex", width: 80, height: 80, alignItems: "center", justifyContent: "center", textAlign: "center", fontSize: "0.7rem", border: "1px solid var(--edge)", borderRadius: 8, background: "var(--background)", padding: 4, overflow: "hidden", wordBreak: "break-all" }}>
                  {isPdf(f.file) ? "📄" : "🖼"} {f.file.name}
                </div>
              )}
              <button
                type="button"
                aria-label={`Remove ${f.file.name}`}
                onClick={() => remove(f.key)}
                style={{ position: "absolute", top: -6, right: -6, width: 22, height: 22, borderRadius: 999, border: "1px solid var(--edge)", background: "var(--background)", cursor: "pointer", fontSize: 12, lineHeight: "18px", padding: 0 }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      <p style={{ margin: 0, fontSize: "0.72rem", color: "var(--muted-text)" }}>
        {required ? "Required — at least one. " : ""}Any photo format (PNG, JPG, HEIC…) or PDF, kept as uploaded. Up to {MAX_FILES} files, 10 MB each,
        20 MB together. Every file is attached to every item scanned above.
      </p>
    </div>
  );
}
