import { foGrievanceEscalationPng } from "@/lib/handover-docs/fo-grievance-escalation";

// Public on purpose, no login required: linked from the receipt email, which goes to FOs/IFOs who often have no app login.
export async function GET() {
  return new Response(new Uint8Array(foGrievanceEscalationPng()), {
    headers: {
      "Content-Type": "image/png",
      "Content-Disposition": 'inline; filename="FO-Grievance-Escalation.png"',
      "Cache-Control": "public, max-age=3600",
    },
  });
}
