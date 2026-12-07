import { ReplitConnectors } from "@replit/connectors-sdk";
import { getStore } from "@/lib/store";
import { buildAttentionReport, howLong, loadAttentionFacts, type AttentionReport } from "@/lib/attention";
import { istTimestamp } from "@/lib/time";

/**
 * Posts the Need attention list to one Slack channel, one message per city, at fixed IST times.
 * Runs only in the published app (instrumentation.ts), so the dev server never posts too.
 * The channel can be changed with the SLACK_ATTENTION_CHANNEL env var.
 */
export const SLACK_CHANNEL = process.env.SLACK_ATTENTION_CHANNEL || "irl-ops-inventory";
/** IST hours to post at. */
export const SLACK_HOURS = [2, 8, 11, 15, 18];
/** settings row that remembers the last slot posted, so a restart never posts the same slot twice. */
const LAST_SLOT_KEY = "slack_attention_last_slot";
/** Lines per city message; the rest is "+N more" with a link. */
const MAX_LINES = 40;

type Delayed = AttentionReport["delayed"][number];

/** One Slack message (mrkdwn) per city with late items, biggest city first. Pure. */
export function cityMessages(delayed: Delayed[], when: string, baseUrl: string): { city: string; text: string }[] {
  const byCity = new Map<string, Delayed[]>();
  for (const r of delayed) {
    const c = r.city || "Unknown";
    const list = byCity.get(c);
    if (list) list.push(r);
    else byCity.set(c, [r]);
  }
  return [...byCity.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([city, rows]) => {
      // One line per person (or hub): their late items by type, e.g. "3 SD cards, 2 Rigs".
      const groups = new Map<string, { person: string; role: string; issue: string; types: Map<string, number>; hours: number }>();
      for (const r of rows) {
        const k = `${r.person}|${r.role}|${r.issue}`;
        let g = groups.get(k);
        if (!g) groups.set(k, (g = { person: r.person, role: r.role, issue: r.issue, types: new Map(), hours: 0 }));
        g.types.set(r.type, (g.types.get(r.type) ?? 0) + 1);
        g.hours = Math.max(g.hours, r.hours);
      }
      const what = (types: Map<string, number>) =>
        [...types.entries()].map(([t, n]) => `${n} ${t}${n === 1 ? "" : "s"}`).join(", ");
      const lines = [...groups.values()]
        .sort((a, b) => b.hours - a.hours || a.person.localeCompare(b.person))
        .map((g) => `• ${g.person} (${g.role}) – ${what(g.types)} – ${g.issue} – ${howLong(g.hours)}`);
      const shown = lines.slice(0, MAX_LINES);
      if (lines.length > shown.length) shown.push(`…and ${lines.length - shown.length} more`);
      const link = baseUrl ? `\n<${baseUrl}/attention?${new URLSearchParams({ city })}|Open in app>` : "";
      return {
        city,
        text: `*${city} – ${rows.length} item${rows.length === 1 ? "" : "s"} need attention* (${when})\n${shown.join("\n")}${link}`,
      };
    });
}

async function slack(connectors: ReplitConnectors, path: string, body: Record<string, unknown>) {
  const res = await connectors.proxy("slack", path, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; error?: string };
  if (!json.ok) throw new Error(`Slack ${path}: ${json.error ?? res.status}`);
  return json;
}

/** Builds the report and posts it. Returns how many messages were sent. */
export async function postAttentionToSlack(now = new Date()): Promise<number> {
  const store = getStore();
  const [items, people, hubs] = await Promise.all([store.list("items"), store.list("people"), store.list("hubs")]);
  const report = buildAttentionReport(items, await loadAttentionFacts(store, items, now), people, hubs, now);
  const host = (process.env.REPLIT_DOMAINS ?? "").split(",")[0];
  const when = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(now);
  const messages = cityMessages(report.delayed, when, host ? `https://${host}` : "");
  const connectors = new ReplitConnectors();
  const channel = SLACK_CHANNEL.replace(/^#/, "");
  if (messages.length === 0) {
    await slack(connectors, "/chat.postMessage", { channel, text: `Nothing needs attention right now (${when}).`, mrkdwn: true });
    return 1;
  }
  for (const m of messages) {
    await slack(connectors, "/chat.postMessage", { channel, text: m.text, mrkdwn: true, unfurl_links: false });
    await new Promise((r) => setTimeout(r, 1100)); // Slack asks for about one message per second
  }
  return messages.length;
}

/** "2026-12-07T08" when now is inside one of SLACK_HOURS (first 30 minutes), else "". */
export function slotOf(now: Date): string {
  const ist = istTimestamp(now);
  const hour = Number(ist.slice(11, 13));
  const minute = Number(ist.slice(14, 16));
  return SLACK_HOURS.includes(hour) && minute < 30 ? ist.slice(0, 13) : "";
}

let running = false;

/** Called every minute: posts once per slot. The slot is claimed in settings before posting. */
export async function slackTick(now = new Date()) {
  const slot = slotOf(now);
  if (!slot || running) return;
  running = true;
  try {
    const store = getStore();
    const settings = await store.list("settings");
    if (settings.find((s) => s.key === LAST_SLOT_KEY)?.value === slot) return;
    await store.upsert("settings", [
      { key: LAST_SLOT_KEY, value: slot, updated_at: istTimestamp(now), updated_by: "slack-alerts", updated_by_name: "Slack alerts" },
    ]);
    const sent = await postAttentionToSlack(now);
    console.log(`[slack] posted ${sent} Need attention message(s) for ${slot} to #${SLACK_CHANNEL}`);
  } catch (e) {
    console.error("[slack] Need attention post failed:", e);
  } finally {
    running = false;
  }
}
