/**
 * Runs once when the server starts. In production (Supabase store) it starts downloading the main tables
 * straight away, in the background, so the first person to open the app after a publish or restart does
 * not wait ~20 s for the full history to load. The server is ready at once; this does not block it.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.STORE === "supabase" && process.env.DATABASE_URL) {
    const { dailyTick } = await import("./lib/inventory-daily");
    // Development still captures snapshots, but must never claim or send admin alerts.
    const published = process.env.NODE_ENV === "production" && process.env.REPLIT_DEPLOYMENT === "1";
    const poster = published ? (await import("./lib/slack-alert")).publishedSlackPoster : undefined;
    const tick = () => void dailyTick(poster);
    tick();
    setInterval(tick, 60_000).unref();
  }
  // Need attention to Slack at fixed IST times: published app only, so the dev server never posts as well.
  if (process.env.NODE_ENV === "production" && process.env.REPLIT_DEPLOYMENT === "1") {
    const { expireTickets } = await import("./lib/qc-expiry");
    void expireTickets();
    setInterval(() => void expireTickets(), 60_000).unref();
    if (process.env.DATABASE_URL && process.env.STORE === "supabase") {
      const { foReminderTick } = await import("./lib/fo-reminders");
      void foReminderTick();
      setInterval(() => void foReminderTick(), 60_000).unref();
    }
    const { slackTick } = await import("./lib/slack-attention");
    setInterval(() => void slackTick(), 60_000).unref();
    const { hardwareTick } = await import("./lib/hardware-alert");
    void hardwareTick();
    setInterval(() => void hardwareTick(), 60_000).unref();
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
  // Warm login data first. Two workers leave room for real requests during startup.
  const priority = (t: string) => t === "users" || t === "people" ? 0 : t === "hub_photos" ? 2 : 1;
  tabs.sort((a, b) => priority(a) - priority(b));
  let failed = 0;
  async function warm() {
    for (let tab = tabs.shift(); tab; tab = tabs.shift()) {
      try {
        await store.list(tab);
      } catch {
        failed++;
        console.error("[warm-up] table unavailable", { tab });
      }
    }
  }
  void Promise.all([warm(), warm()]).then(() => {
    console.log(`[warm-up] all tables loaded in ${Date.now() - started}ms${failed ? `, ${failed} failed` : ""}`);
  });
  if (process.env.REPLIT_DEPLOYMENT === "1") {
    void import("./lib/mmt-sheet").then(({ readMmtSheet }) => readMmtSheet())
      .catch(() => console.error("[warm-up] Travel Desk unavailable"));
  }
}
