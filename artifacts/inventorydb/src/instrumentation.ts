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
  // Every table: a page that needs a table no one has read yet since the start would otherwise wait for it.
  const { TABS } = await import("./lib/schema");
  const tabs = Object.keys(TABS) as (keyof typeof TABS)[];
  const started = Date.now();
  void Promise.allSettled(tabs.map((t) => store.list(t))).then((results) => {
    const failed = results.filter((r) => r.status === "rejected").length;
    console.log(`[warm-up] all tables loaded in ${Date.now() - started}ms${failed ? `, ${failed} failed` : ""}`);
  });
}
