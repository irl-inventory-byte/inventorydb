import { ReplitConnectors } from "@replit/connectors-sdk";
import { getStore } from "@/lib/store";
import { buildAttentionReport, howLong, loadAttentionFacts, type AttentionReport } from "@/lib/attention";
import { istTimestamp } from "@/lib/time";
import { formatMobile } from "@/lib/mobile";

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

type Delayed = AttentionReport["delayed"][number];

/** Rows per Slack message: long cities are split over several messages. */
const ROWS_PER_MESSAGE = 50;
/** Longest a cell can be; longer values are cut with an ellipsis so one long name can't stretch the table. */
const MAX_CELL = 28;

const pad = (v: string, w: number) => (v.length > w ? v.slice(0, w - 1) + "…" : v.padEnd(w));

/**
 * One table per city, one row per late item held by an FO or IFO:
 *   FO/IFO | Contact | Item type | Asset Tag (item ID when there is none) | Delay
 * Long cities are split into several messages. Pure.
 */
export function cityMessages(
  delayed: Delayed[],
  mobileOfItem: Map<string, string>,
  when: string,
  baseUrl: string,
  /** Asset Tag per item (mobiles); shown instead of the IMEI. Items without one show their ID. */
  assetTagOf: Map<string, string> = new Map(),
): { city: string; text: string }[] {
  const byCity = new Map<string, Delayed[]>();
  for (const r of delayed) {
    if (r.role !== "FO" && r.role !== "IFO") continue;
    const c = r.city || "Unknown";
    const list = byCity.get(c);
    if (list) list.push(r);
    else byCity.set(c, [r]);
  }
  const out: { city: string; text: string }[] = [];
  const cities = [...byCity.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [city, rows] of cities) {
    rows.sort((a, b) => a.person.localeCompare(b.person) || b.hours - a.hours || a.id.localeCompare(b.id));
    // City | FO/IFO | Contact | Item type | Asset Tag / ID | Delay, every column as wide as its longest
    // value in the message, so the columns line up in Slack's fixed-width block.
    const cells = rows.map((r) => [
      city,
      `${r.person} (${r.role})`,
      mobileOfItem.get(r.id) ? formatMobile(mobileOfItem.get(r.id)!) : "-",
      r.type,
      assetTagOf.get(r.id) || r.id,
      howLong(r.hours),
    ]);
    const head = ["City", "FO/IFO", "Contact", "Item type", "Asset Tag / ID", "Delay"];
    const parts = Math.ceil(cells.length / ROWS_PER_MESSAGE);
    for (let i = 0; i < parts; i++) {
      const chunk = cells.slice(i * ROWS_PER_MESSAGE, (i + 1) * ROWS_PER_MESSAGE);
      const widths = head.map((h, c) => Math.min(MAX_CELL, Math.max(h.length, ...chunk.map((row) => row[c].length))));
      const line = (row: string[]) => row.map((v, c) => pad(v, widths[c])).join(" | ").trimEnd();
      const rule = widths.map((w) => "-".repeat(w)).join("-+-");
      const tableText = [line(head), rule, ...chunk.map(line)].join("\n");
      const title =
        i === 0
          ? `*${city}* – ${rows.length} item${rows.length === 1 ? "" : "s"} with FO/IFO need attention (${when})`
          : `*${city}* (continued ${i + 1}/${parts})`;
      const link = i === parts - 1 && baseUrl ? `\n<${baseUrl}/attention?${new URLSearchParams({ city })}|Open in app>` : "";
      out.push({ city, text: `${title}\n\`\`\`\n${tableText}\n\`\`\`${link}` });
    }
  }
  return out;
}

/** The "Asset Tag" saved in an item's details, or "". */
function assetTag(raw: string | undefined): string {
  try {
    const a: unknown = JSON.parse(raw || "{}");
    return a && typeof a === "object" ? String((a as Record<string, unknown>)["Asset Tag"] ?? "").trim() : "";
  } catch {
    return "";
  }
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

/** Posts one plain message to SLACK_CHANNEL (used for one-off alerts such as receipt emails stopping). */
export async function postSlackText(text: string): Promise<void> {
  await slack(new ReplitConnectors(), "/chat.postMessage", { channel: SLACK_CHANNEL.replace(/^#/, ""), text, mrkdwn: true, unfurl_links: false });
}

/** Builds the report and posts it. Returns how many messages were sent. */
export async function postAttentionToSlack(now = new Date()): Promise<number> {
  const store = getStore();
  const [items, people, hubs] = await Promise.all([store.list("items"), store.list("people"), store.list("hubs")]);
  const report = buildAttentionReport(items, await loadAttentionFacts(store, items, now), people, hubs, now);
  const host = (process.env.REPLIT_DOMAINS ?? "").split(",")[0];
  const when = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(now);
  const holderOf = new Map(items.map((i) => [i.item_id, i.current_holder]));
  const mobileOf = new Map(people.map((p) => [p.person_id, p.mobile]));
  const mobileOfItem = new Map(report.delayed.map((r) => [r.id, mobileOf.get(holderOf.get(r.id) ?? "") ?? ""]));
  const assetTagOf = new Map(items.map((i) => [i.item_id, assetTag(i.attributes)]));
  const messages = cityMessages(report.delayed, mobileOfItem, when, host ? `https://${host}` : "", assetTagOf);
  const connectors = new ReplitConnectors();
  const channel = SLACK_CHANNEL.replace(/^#/, "");
  if (messages.length === 0) {
    await slack(connectors, "/chat.postMessage", { channel, text: `No FO/IFO items need attention right now (${when}).`, mrkdwn: true });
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
