/**
 * Runs once when the server starts. In production (Supabase store) it starts downloading the main tables
 * straight away, in the background, so the first person to open the app after a publish or restart does
 * not wait ~20 s for the full history to load. The server is ready at once; this does not block it.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Need attention to Slack at fixed IST times: published app only, so the dev server never posts as well.
  if (process.env.NODE_ENV === "production" && process.env.REPLIT_DEPLOYMENT === "1") {
    const { slackTick } = await import("./lib/slack-attention");
    setInterval(() => void slackTick(), 60_000).unref();
  }
  if (process.env.NODE_ENV !== "production" || process.env.STORE !== "supabase") return;
  // Memory use every 10 minutes, so a slow climb towards the heap limit shows in the deployment logs.
  const { getHeapStatistics } = await import("node:v8");
  const mb = (n: number) => Math.round(n / 1048576);
  let tick = 0;
  let nearLimit = 0;
  setInterval(() => {
    const h = getHeapStatistics();
    const share = h.used_heap_size / h.heap_size_limit;
    if (++tick % 10 === 0 || share > 0.85) {
      console.log(`[memory] heap ${mb(h.used_heap_size)} of ${mb(h.heap_size_limit)} MB, rss ${mb(process.memoryUsage().rss)} MB`);
    }
    // Close to the limit, Node spends nearly all its time collecting garbage and stops answering: the site
    // hangs without crashing (seen twice on the 2 GB machine). Three minutes in a row above 92%: exit, so the
    // host starts a fresh process (back in about a minute) instead of hanging for hours.
    nearLimit = share > 0.92 ? nearLimit + 1 : 0;
    if (nearLimit >= 3) {
      console.error(`[memory] heap ${mb(h.used_heap_size)} of ${mb(h.heap_size_limit)} MB for 3 minutes: restarting`);
      process.exit(1);
    }
  }, 60_000).unref();
  const { getStore } = await import("./lib/store");
  const store = getStore();
  // Every table: a page that needs a table no one has read yet since the start would otherwise wait for it.
  const { TABS } = await import("./lib/schema");
  // Not events: that table is never read whole (see CachedBackend.readAll). Not lost_attachments either: pages
  // read only the listed items' rows (Store.lostAttachments), and old rows can hold whole files inline.
  const tabs = (Object.keys(TABS) as (keyof typeof TABS)[]).filter((t) => t !== "events" && t !== "lost_attachments");
  const started = Date.now();
  void Promise.allSettled(tabs.map((t) => store.list(t))).then((results) => {
    const failed = results.filter((r) => r.status === "rejected").length;
    console.log(`[warm-up] all tables loaded in ${Date.now() - started}ms${failed ? `, ${failed} failed` : ""}`);
  });
}
