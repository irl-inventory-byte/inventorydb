import { foEtiquetteGuidePdf } from "@/lib/handover-docs/fo-etiquette-guide";

// Public on purpose, no login required: linked from the receipt email, which goes to FOs/IFOs who often have no app login.
export async function GET() {
  return new Response(new Uint8Array(foEtiquetteGuidePdf()), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="FO-Etiquette-Guide.pdf"',
      "Cache-Control": "public, max-age=3600",
    },
  });
}
