import { refuseIfViewOnly } from "./store/view-only";
import { randomUUID } from "node:crypto";
import { getStore, getSwitching } from "@/lib/store";
import { istTimestamp } from "@/lib/time";

/**
 * Proof files (photos in any format, PDFs) attached when items are reported Lost, Broken or Retired.
 * Each file is kept once, unchanged, in `report_files` (Replit Postgres, bytea) and served by
 * /api/report-file/<id>; `lost_attachments` rows only hold that link, so the kept (in-memory) copy
 * of that table stays small however big the files are.
 */

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "avif"]);

/** "image", "pdf", or null when the file is neither (SVG is refused: it can carry scripts). */
export function fileKind(name: string, type: string): "image" | "pdf" | null {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if (type === "image/svg+xml" || ext === "svg") return null;
  if (type.startsWith("image/") || IMAGE_EXT.has(ext)) return "image";
  return null;
}

function poolOrThrow() {
  const pool = getSwitching()?.pool;
  if (!pool) throw new Error("File uploads need the Replit database (DATABASE_URL).");
  return pool;
}

export type SavedFile = { url: string; kind: "image" | "pdf"; name: string };

/**
 * Checks and stores every "file" field of a form. Returns the saved links, or an error message
 * (nothing is stored when any file fails the checks).
 */
export async function saveReportFiles(formData: FormData, by: string): Promise<{ files: SavedFile[]; error?: string }> {
  await refuseIfViewOnly();
  const picked = formData.getAll("file").filter((v): v is File => typeof v === "object" && v !== null && "arrayBuffer" in v && v.size > 0);
  if (!picked.length) return { files: [] };
  if (picked.length > MAX_FILES) return { files: [], error: `Attach at most ${MAX_FILES} files.` };
  const bad = picked.filter((f) => !fileKind(f.name, f.type));
  if (bad.length) return { files: [], error: `Only photos and PDFs can be attached (not: ${bad.map((f) => f.name).join(", ")}).` };
  const big = picked.filter((f) => f.size > MAX_FILE_BYTES);
  if (big.length) return { files: [], error: `Each file must be under 10 MB (too big: ${big.map((f) => f.name).join(", ")}).` };
  if (picked.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) return { files: [], error: "All files together must be under 20 MB." };

  const pool = poolOrThrow();
  const now = istTimestamp();
  const saved: SavedFile[] = [];
  for (const f of picked) {
    const id = `rf-${randomUUID()}`;
    const kind = fileKind(f.name, f.type)!;
    const mime = kind === "pdf" ? "application/pdf" : f.type.startsWith("image/") ? f.type : "";
    await pool.query(
      `insert into report_files (file_id, name, mime, size, data, recorded_at, recorded_by) values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, f.name.slice(0, 200), mime, f.size, Buffer.from(await f.arrayBuffer()), now, by.toLowerCase()],
    );
    saved.push({ url: `/api/report-file/${id}`, kind, name: f.name });
  }
  return { files: saved };
}

/** Stores one uploaded file of the wanted kind (e.g. an IFO trip's receipt PDF or check-in photo). */
export async function saveOneFile(f: File, want: "image" | "pdf", by: string): Promise<SavedFile> {
  await refuseIfViewOnly();
  const kind = fileKind(f.name, f.type);
  if (kind !== want) throw new Error(want === "pdf" ? "Upload a PDF file only." : "Upload a photo.");
  if (f.size > MAX_FILE_BYTES) throw new Error("The file must be under 10 MB.");
  const id = `rf-${randomUUID()}`;
  const mime = kind === "pdf" ? "application/pdf" : f.type.startsWith("image/") ? f.type : "";
  await poolOrThrow().query(
    `insert into report_files (file_id, name, mime, size, data, recorded_at, recorded_by) values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, f.name.slice(0, 200), mime, f.size, Buffer.from(await f.arrayBuffer()), istTimestamp(), by.toLowerCase()],
  );
  return { url: `/api/report-file/${id}`, kind, name: f.name };
}

export async function readReportFile(id: string) {
  const pool = poolOrThrow();
  const res = await pool.query<{ name: string; mime: string; data: Buffer }>(
    "select name, mime, data from report_files where file_id = $1",
    [id],
  );
  return res.rows[0];
}

/** Links every saved file to every item (one lost_attachments row each), so each item's page lists them all. */
export async function linkReportFiles(itemIds: string[], files: SavedFile[], by: string, byName: string) {
  if (!files.length || !itemIds.length) return;
  const recordedAt = istTimestamp();
  await getStore().appendRows(
    "lost_attachments",
    itemIds.flatMap((itemId) =>
      files.map((f) => ({
        attachment_id: `la-${randomUUID().slice(0, 8)}`,
        item_id: itemId,
        recorded_at: recordedAt,
        recorded_by: by.toLowerCase(),
        recorded_by_name: byName,
        photo: f.kind === "image" ? f.url : "",
        pdf: f.kind === "pdf" ? f.url : "",
      })),
    ),
  );
}
