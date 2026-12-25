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
type CityMessage = { city: string; text: string; blocks: Record<string, unknown>[] };

/** Keep totals and numbering city-wide, including when the table spans messages. */
export function cityMessages(
  delayed: Delayed[],
  mobileOfItem: Map<string, string>,
  when: string,
  baseUrl: string,
  /** Asset Tag per item (mobiles); shown instead of the IMEI. Items without one show their ID. */
  assetTagOf: Map<string, string>,
  holderOf: Map<string, string>,
): CityMessage[] {
  const byCity = new Map<string, Delayed[]>();
  for (const r of delayed) {
    if (r.role !== "FO" && r.role !== "IFO") continue;
    const c = r.city || "Unknown";
    const list = byCity.get(c);
    if (list) list.push(r);
    else byCity.set(c, [r]);
  }
  const out: CityMessage[] = [];
  const cities = [...byCity.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [city, rows] of cities) {
    rows.sort((a, b) => a.person.localeCompare(b.person) || b.hours - a.hours || a.id.localeCompare(b.id));
    const people = new Set(rows.map(r => holderOf.get(r.id) || `${r.role}:${r.person}`));
    const cells = rows.map((r, index) => [
      String(index + 1), r.person, r.role,
      mobileOfItem.get(r.id) ? formatMobile(mobileOfItem.get(r.id)!) : "-",
      r.type, assetTagOf.get(r.id) || r.id, howLong(r.hours),
    ]);
    const head = ["S.No.", "FO/IFO Name", "Role", "Contact", "Item Type", "Asset Tag / ID", "Delay"];
    const parts = Math.ceil(cells.length / ROWS_PER_MESSAGE);
    const label = city.replace(/[<>|\r\n]/g, " ").slice(0, 90);
    const link = baseUrl ? `\n\n<${baseUrl}/attention?${new URLSearchParams({ city })}|View ${label} Need Attention Report>` : "";
    for (let i = 0; i < parts; i++) {
      const chunk = cells.slice(i * ROWS_PER_MESSAGE, (i + 1) * ROWS_PER_MESSAGE);
      const title = `🔴 Need Attention | ${label}${parts > 1 ? ` (${i + 1}/${parts})` : ""}`;
      out.push({ city, text: `${title} — ${rows.length} delayed items, ${people.size} FOs/IFOs (${when})`, blocks: [
        { type: "header", text: { type: "plain_text", text: title } },
        { type: "section", text: { type: "mrkdwn", text: `${when}\n\nHi Team,\n\nThe following inventory items are overdue for return. Please follow up with the respective FOs and IFOs and ensure the items are returned.` } },
        { type: "table", rows: [head, ...chunk].map(row => row.map(value => ({ type: "raw_text", text: value.slice(0, 500) || "—" }))) },
        { type: "section", text: { type: "mrkdwn", verbatim: true, text: `*Total delayed items:* ${rows.length}\n*Total FOs/IFOs:* ${people.size}${link}` } },
      ] });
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
  const date = now.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
  const time = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true }).toUpperCase();
  const when = `*Date:* ${date} | *Time:* ${time} IST`;
  const holderOf = new Map(items.map((i) => [i.item_id, i.current_holder]));
  const mobileOf = new Map(people.map((p) => [p.person_id, p.mobile]));
  const mobileOfItem = new Map(report.delayed.map((r) => [r.id, mobileOf.get(holderOf.get(r.id) ?? "") ?? ""]));
  const assetTagOf = new Map(items.map((i) => [i.item_id, assetTag(i.attributes)]));
  const messages = cityMessages(report.delayed, mobileOfItem, when, host ? `https://${host}` : "", assetTagOf, holderOf);
  const connectors = new ReplitConnectors();
  const channel = SLACK_CHANNEL.replace(/^#/, "");
  if (messages.length === 0) {
    await slack(connectors, "/chat.postMessage", { channel, text: `No FO/IFO items need attention right now (${date}, ${time} IST).`, mrkdwn: true });
    return 1;
  }
  for (const m of messages) {
    await slack(connectors, "/chat.postMessage", { channel, text: m.text, blocks: m.blocks, mrkdwn: true, unfurl_links: false });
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
