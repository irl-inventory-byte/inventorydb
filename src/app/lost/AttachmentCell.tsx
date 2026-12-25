import type { LostAttachment } from "@/lib/schema";

/** The photos / PDFs attached to one item's Lost, Broken or Retired report, as small thumbnails and links. */
export default function AttachmentCell({ itemId, files }: { itemId: string; files: LostAttachment[] }) {
  if (files.length === 0) return <span style={{ color: "var(--muted-text)" }}>—</span>;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, maxWidth: 190 }}>
      {files.map((f, i) =>
        f.photo ? (
          <a key={f.attachment_id || i} href={f.photo} target="_blank" rel="noreferrer" style={{ display: "inline-block" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={f.photo}
              alt={`Photo ${i + 1}`}
              loading="lazy"
              style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid var(--rule)", fontSize: "0.7rem" }}
            />
          </a>
        ) : (
          <a key={f.attachment_id || i} href={f.pdf} target="_blank" rel="noreferrer" download={`${itemId}-${i + 1}.pdf`} style={{ display: "block", fontSize: "0.8rem" }}>
            📄 PDF {i + 1}
          </a>
        ),
      )}
    </div>
  );
}

/** Every attachment per item, newest first (one report can attach several; an item can be reported again). */
export function attachmentsByItem(attachments: LostAttachment[]) {
  const by = new Map<string, LostAttachment[]>();
  for (const a of attachments) {
    if (!a.photo && !a.pdf) continue;
    const list = by.get(a.item_id) ?? [];
    list.push(a);
    by.set(a.item_id, list);
  }
  for (const list of by.values()) list.sort((a, b) => Date.parse(b.recorded_at || "0") - Date.parse(a.recorded_at || "0"));
  return by;
}
