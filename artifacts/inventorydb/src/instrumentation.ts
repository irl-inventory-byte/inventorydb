/**
 * Runs once when the server starts. In production (Supabase store) it starts downloading the main tables
 * straight away, in the background, so the first person to open the app after a publish or restart does
 * not wait ~20 s for the full history to load. The server is ready at once; this does not block it.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NODE_ENV !== "production" || process.env.STORE !== "supabase") return;
  const { getStore } = await import("./lib/store");
  const store = getStore();
  const tabs = [
    "events",
    "items",
    "people",
    "hubs",
    "users",
    "settings",
    "qc_checks",
    "hardware_updates",
    "acknowledgments",
    "delay_notes",
    "rig_reports",
    "audits",
    "attention_notes",
  ] as const;
  const started = Date.now();
  void Promise.allSettled(tabs.map((t) => store.list(t))).then((results) => {
    const failed = results.filter((r) => r.status === "rejected").length;
    console.log(`[warm-up] main tables loaded in ${Date.now() - started}ms${failed ? `, ${failed} failed` : ""}`);
  });
}
