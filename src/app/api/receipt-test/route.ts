import { headers } from "next/headers";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import { saveReceipt } from "@/lib/receipt-archive";
import { istTimestamp } from "@/lib/time";

// Admin-only check for the receipt archive.
// Open /api/receipt-test in the browser to save the latest send's receipt,
// or /api/receipt-test?batch=b-xxxx for a specific batch.
// Shows exactly which step fails (PDF, Drive upload or Sheet); an email failure is reported as an error
// too, even though the receipt is still archived.
export async function GET(request: Request) {
  const me = await requireRole("admin");
  if (me.viewOnly) return Response.json({ error: "View-only logins can't send test receipts." }, { status: 403 });

  let batch = new URL(request.url).searchParams.get("batch") ?? "";

  if (!batch) {
    // Sends in the last 7 days are enough to find the latest one.
    const events = await getStore().events({
      actions: ["check_out"],
      since: istTimestamp(new Date(Date.now() - 7 * 86_400_000)),
    });
    const latestSend = events
      .filter((e) => e.action === "check_out" && e.batch_id)
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))[0];
    batch = latestSend?.batch_id ?? "";
  }

  if (!batch) {
    return Response.json({ ok: false, error: "No sent batches found." });
  }

  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");

  try {
    const result = await saveReceipt(batch, `${proto}://${host}`);
    if (result.emailError) {
      // The PDF and Sheets row were still saved; only the email step failed, so report that clearly.
      return Response.json({
        ok: false,
        batch,
        error: result.emailError,
        archived: "The receipt was still saved to Drive and the Receipts sheet.",
        ...result,
      });
    }
    return Response.json({ ok: true, batch, ...result });
  } catch (error) {
    return Response.json({
      ok: false,
      batch,
      serviceAccount: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ?? "(not set)",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
