import { requireRole } from "@/lib/authz";
import { fileKind, readReportFile } from "@/lib/report-files";

/**
 * One proof file (photo or PDF) from a Lost / Broken / Retired report.
 * GET /api/report-file/<file_id>. Any signed-in login may view.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireRole();
  const { id } = await params;
  const file = await readReportFile(decodeURIComponent(id));
  if (!file) return new Response("File not found", { status: 404 });
  const kind = fileKind(file.name, file.mime);
  // Photos the browser can show and PDFs open in the tab; anything else (e.g. HEIC) downloads.
  const viewable = kind === "pdf" || (kind === "image" && /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(file.mime));
  const type = viewable ? file.mime : "application/octet-stream";
  const safe = file.name.replace(/[^\w.\- ]+/g, "_");
  return new Response(new Uint8Array(file.data), {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `${viewable ? "inline" : "attachment"}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      "X-Content-Type-Options": "nosniff",
      // A file never changes under the same id.
      "Cache-Control": "private, max-age=86400, immutable",
    },
  });
}
