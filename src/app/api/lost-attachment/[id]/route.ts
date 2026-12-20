import { storeForAll, VIEW_ROLES } from "@/lib/access";
import { requireRole } from "@/lib/authz";

/**
 * A photo or PDF stored inline (as a "data:" URL) in an old lost_attachments row, from before files were
 * kept in report_files. GET /api/lost-attachment/<attachment_id>?part=photo|pdf. Lists link here instead of
 * embedding the body, so a page only downloads the files someone actually opens.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireRole(...VIEW_ROLES);
  const { id } = await params;
  const part = new URL(request.url).searchParams.get("part") === "pdf" ? "pdf" : "photo";
  // Same item-type visibility as the Lost / Broken / Retired pages.
  const body = await storeForAll(user.role).lostAttachmentBody(decodeURIComponent(id), part);
  const m = body ? /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,([\s\S]*)$/.exec(body) : null;
  if (!m) return new Response("File not found", { status: 404 });
  const data = m[3] ? Buffer.from(m[4], "base64") : Buffer.from(decodeURIComponent(m[4]));
  const mime = m[1].toLowerCase();
  // Only types the browser shows safely are served inline; anything else (e.g. SVG) downloads.
  const viewable = mime === "application/pdf" || /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime);
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": viewable ? mime : "application/octet-stream",
      "Content-Disposition": `${viewable ? "inline" : "attachment"}; filename="${id.replace(/[^\w.-]+/g, "_")}-${part}"`,
      "X-Content-Type-Options": "nosniff",
      // An attachment row is never edited in place.
      "Cache-Control": "private, max-age=86400, immutable",
    },
  });
}
