import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";

/**
 * One Hub Overview photo as an image, so the page itself stays small.
 * GET /api/hub-photo/<photo_id>. Any signed-in login may view.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireRole();
  const { id } = await params;
  const photo = (await getStore().list("hub_photos")).find((p) => p.photo_id === decodeURIComponent(id));
  const m = photo?.photo.match(/^data:(image\/[a-z]+);base64,(.+)$/);
  if (!m) return new Response("Photo not found", { status: 404 });
  return new Response(Buffer.from(m[2], "base64"), {
    headers: {
      "Content-Type": m[1],
      // A photo never changes under the same id.
      "Cache-Control": "private, max-age=86400, immutable",
    },
  });
}
