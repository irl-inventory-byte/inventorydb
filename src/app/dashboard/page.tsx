import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import type { CSSProperties } from "react";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { LATE_AFTER_HOURS, computeDashboard, lastMoveTimes, loadEventFacts } from "@/lib/dashboard";
import { buildHubTree, type HubNode } from "@/lib/hub-tree";
import { ROLE_LABELS, STATUS_LABELS, one } from "@/lib/labels";
import { STATUSES } from "@/lib/schema";
import type { Acknowledgment, AppUser, DelayNote, HardwareUpdate, QcCheck, Status } from "@/lib/schema";
import { HANDLER_ROLES, INVENTORY_ROLES, NOT_RSM, allowedTypes, canSeeType, storeFor, storeForAll, typeParam } from "@/lib/access";
import TypeSwitch from "../TypeSwitch";
import RoleSwitch from "../RoleSwitch";
import { BarList, n, type BarRow } from "./charts";
import { DailyMoves, HourlyMoves } from "./daily-moves";
import { FieldUsageCard } from "./field-usage";
import { fieldUsage, usageFilterOptions } from "@/lib/field-usage";
import { dailyMoves, hourlyMoves, manyValues, moveFilterOptions, pickRange } from "@/lib/daily-moves";
import { formatIst, istDate } from "@/lib/time";
import { currentHoldNotes } from "@/lib/attention";
import styles from "./dashboard.module.css";
import { HubOrgChart, countHidden } from "./hub-tree-view";
import AttentionFilter from "./attentionfilter";
import { Icon, type IconName } from "./icons";
import { addDelayNote, deleteDelayNote, setBrokenStorageOverride, setRetiredBaseline } from "./actions";
import { SummaryKpis } from "./summary-kpis";
import { PowerBankSummary } from "./power-bank-summary";
import { RIG_STATES, RIG_STATE_LABELS, rigState, type RigState } from "@/lib/rig-state";
import { NO_ACTIVITY_DAYS, RigMetrics } from "./rig-metrics";
import { ackAvgResponseMinutes, ackByCity, ackByDay, ackByHour, ackByRole, formatResponseMinutes } from "@/lib/ack-stats";
import AckChart from "./AckChart";
import { inactiveRigs, loadRigFacts } from "@/lib/rig-metrics";
import { getStore } from "@/lib/store";
import { cachedRender } from "@/lib/page-cache";
import { lastEventsFor } from "@/lib/event-lookup";
import Pager, { pageOf } from "../Pager";
import { MonthlyReportCard } from "./monthly-report";
import { buildMonthlyReport, loadMonthlyFacts, pickFilter } from "@/lib/monthly-report";
import type { Item } from "@/lib/schema";
import { rigTeamHubs, productivityTeamHubs } from "@/lib/rig-hub";
import { LONG_HELD_DAYS } from "@/lib/rsm";

const inventory = (params: Record<string, string>) => `/inventory?${new URLSearchParams(params)}`;

/** SD card capacity ("256 GB" / "512 GB" / "Unknown") from the saved "capacity" attribute, same normalization as the Inventory page. */
function cardStorage(raw: string): string {
  let attributes: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) attributes = parsed as Record<string, unknown>;
  } catch {
    // Missing or invalid details count as "Unknown".
  }
  const rawCapacity = attributes.capacity;
  const capacityText = typeof rawCapacity === "string" || typeof rawCapacity === "number" ? String(rawCapacity).trim() : "";
  const normalized = capacityText.replace(/\s+/g, "").toUpperCase();
  if (normalized === "512GB" || normalized === "512") return "512 GB";
  if (normalized === "256GB" || normalized === "256") return "256 GB";
  return capacityText || "Unknown";
}
/** SD card colour ("Black" / "Green" / "Unknown") from the saved "card_type" attribute — only ever set on SD cards, not rigs. */
function cardColorOf(raw: string): string {
  let attributes: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) attributes = parsed as Record<string, unknown>;
  } catch {
    // Missing or invalid details count as "Unknown".
  }
  const rawColor = attributes.card_type;
  const lower = (typeof rawColor === "string" ? rawColor.trim() : "").toLowerCase();
  if (lower === "black") return "Black";
  if (lower === "green") return "Green";
  return "Unknown";
}
const days = (d: number | null) => (d === null ? "—" : d === 0 ? "today" : `${d}d`);

/** A time as an IST date, e.g. "8 Oct 2026". */
const IST_DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const istDay = (t: number) => IST_DAY.format(new Date(t));

// One row in the "Needs attention" table.
interface Attention {
  key: string;
  person: string;
  role: string;
  city: string; // city of the hub(s) where the items are, e.g. "Bangalore" or "Bangalore, Pune"
  sentBy: string; // who handed these items over, e.g. "Ravi Kumar" or "Ravi Kumar (20), Anita (6)"
  items: number;
  hours: number | null; // how long the oldest item has been out, for sorting longest first; null for lost / damaged
  outFor: string; // "14 hours", "3 days", "—"
  issue: string;
  href: string;
  tone: "critical" | "warning" | "info";
  late?: Item[]; // the delayed items behind this row (out for more than LATE_AFTER_HOURS), shown when the row is opened
}
const GLYPH = { critical: "✕", warning: "▲", info: "●" } as const;
const TONE = { critical: styles.iconCritical, warning: styles.iconWarning, info: styles.iconMuted };

const STATUS_ORDER: Status[] = ["in_stock", "with_fo", "traveling", "with_rig", "with_internal", "pending_qc", "with_qc", "pending_hardware", "with_hardware", "pending", "pending_rsm", "with_rsm", "lost", "damaged", "retired", "rnd"];
const HUB_BARS = 8;

// Shared styles for dark sticky table headers / footers.
const TH_STYLE: CSSProperties = { position: "sticky", top: 0, zIndex: 2, backgroundColor: "var(--heading-bg)", color: "var(--heading-text)" };
const TFOOT_STYLE: CSSProperties = {
  position: "static",
  borderTop: "2px solid #64748b",
  backgroundColor: "var(--heading-bg)",
  color: "var(--heading-text)",
  fontWeight: 700,
};

/* ------------------------------------------------------------------ */
/* MOBILES: the parts only the Mobile dashboard has                     */
/* ------------------------------------------------------------------ */

const TOP = 8;

/** A mobile's saved details (Asset Tag, Serial, Model No., Category, Storage). */
function details(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v ?? "")]));
    }
  } catch {
    // no details
  }
  return {};
}

const mobileList = (params: Record<string, string> = {}) => `/inventory?${new URLSearchParams({ type: "mobile", ...params })}`;
const powerBankList = (params: Record<string, string> = {}) => `/inventory?${new URLSearchParams({ type: "power_bank", ...params })}`;

/** Count mobiles by a label, biggest first; the rest are summed into one "other" bar. */
function bars(items: Item[], labelOf: (i: Item) => string, what: string, href: (label: string) => string): BarRow[] {
  const count = new Map<string, number>();
  for (const i of items) {
    const label = labelOf(i).trim() || "Not set";
    count.set(label, (count.get(label) ?? 0) + 1);
  }
  const sorted = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rows: BarRow[] = sorted.slice(0, TOP).map(([label, value]) => ({
    key: label,
    label,
    value,
    href: href(label),
    tip: `${label}\n${n(value)} ${value === 1 ? "mobile" : "mobiles"}`,
  }));
  const rest = sorted.slice(TOP);
  if (rest.length) {
    const value = rest.reduce((s, [, v]) => s + v, 0);
    rows.push({ key: "other", label: `${rest.length} other ${what}`, value, href: mobileList(), tip: `${rest.length} other ${what}\n${n(value)} mobiles` });
  }
  return rows;
}

/**
 * Dashboard → Mobile, the charts only mobiles have: by category, manufacturer, model and storage. The rest of the
 * page (status tiles, hub hierarchy, moved per day, needs attention, who has items) is the same as for SD cards.
 */
function MobileCharts({ items }: { items: Item[] }) {
  const byCategory = bars(items, (i) => details(i.attributes)["Category"] ?? "", "categories", (l) => mobileList({ q: l }));
  const byMaker = bars(items, (i) => i.brand, "manufacturers", (l) => mobileList({ q: l }));
  const byModel = bars(items, (i) => i.model, "models", (l) => mobileList({ q: l }));
  const byStorage = bars(items, (i) => details(i.attributes)["Storage"] ?? "", "sizes", (l) => mobileList({ q: l }));

  return (
    <>
      {items.length === 0 ? (
        <section className={styles.card}>
          <p className={styles.muted}>
            No mobiles yet. An Admin or IM adds them in Inventory → Mobile → + Add a mobile, by scanning the phone&apos;s
            QR code (IMEI).
          </p>
        </section>
      ) : (
        <>
          <div className={styles.chartRow}>
            <section className={styles.card} aria-label="Mobiles by category">
              <h2>By category</h2>
              <BarList rows={byCategory} />
            </section>
            <section className={styles.card} aria-label="Mobiles by manufacturer">
              <h2>By manufacturer</h2>
              <BarList rows={byMaker} />
            </section>
          </div>
          <div className={styles.chartRow}>
            <section className={styles.card} aria-label="Mobiles by model">
              <h2>By model</h2>
              <BarList rows={byModel} />
            </section>
            <section className={styles.card} aria-label="Mobiles by storage">
              <h2>By storage</h2>
              <BarList rows={byStorage} />
            </section>
          </div>
        </>
      )}

      <p className={styles.muted}>
        <Link href={mobileList()} className={styles.link}>
          See every mobile in Inventory
        </Link>{" "}
        — IMEI, Asset Tag, Serial, Model, Category, Storage and Cost.
      </p>
    </>
  );
}

function PowerBankCharts({ items }: { items: Item[] }) {
  const byMaker = bars(items, (i) => i.brand, "brands", (l) => powerBankList({ q: l }));
  const byModel = bars(items, (i) => i.model, "models", (l) => powerBankList({ q: l }));
  const byColor = bars(items, (i) => details(i.attributes)["color"] ?? "", "colors", (l) => powerBankList({ q: l }));
  const byCapacity = bars(items, (i) => details(i.attributes)["capacity"] ?? "", "capacities", (l) => powerBankList({ q: l }));

  return (
    <>
      {items.length === 0 ? (
        <section className={styles.card}>
          <p className={styles.muted}>
            No power banks yet. An Admin or IM adds them in Inventory → Power Bank → + Add a power bank.
          </p>
        </section>
      ) : (
        <>
          <div className={styles.chartRow}>
            <section className={styles.card} aria-label="Power banks by brand">
              <h2>By brand</h2>
              <BarList rows={byMaker} />
            </section>
            <section className={styles.card} aria-label="Power banks by model">
              <h2>By model</h2>
              <BarList rows={byModel} />
            </section>
          </div>
          <div className={styles.chartRow}>
            <section className={styles.card} aria-label="Power banks by color">
              <h2>By color</h2>
              <BarList rows={byColor} />
            </section>
            <section className={styles.card} aria-label="Power banks by capacity">
              <h2>By capacity</h2>
              <BarList rows={byCapacity} />
            </section>
          </div>
        </>
      )}

      <p className={styles.muted}>
        <Link href={powerBankList()} className={styles.link}>
          See every power bank in Inventory
        </Link>{" "}
        — Asset Tag, Brand, Model, Color, Capacity, Output and Price/Penalty.
      </p>
    </>
  );
}
// Field usage (u…) and hourly chart (h…) filter settings, kept when another dashboard filter is applied.
const EXTRA_KEYS = ["ufrom", "uto", "ucity", "uperson", "umodel", "uout", "htype", "hperson", "hcity", "hrole", "hfrom", "hto"];
const HOURLY_KEYS = ["htype", "hperson", "hcity", "hrole", "hfrom", "hto"];
const MOVE_KEYS = ["mtype", "mperson", "mcity", "mrole", "mfrom", "mto"];
const TYPE_LABELS: Record<string, string> = { sd_card: "SD cards", rig: "Rigs", mobile: "Mobiles", power_bank: "Power Banks" };

type DashboardSearchParams = Record<string, string | string[] | undefined>;

// How long a worked-out dashboard is reused (see lib/page-cache.ts). Anything saved in the app clears it at once.
const DASHBOARD_CACHE_MS = 60_000;
// Up to this old, a kept dashboard is still shown at once while a fresh one is worked out in the background
// for the next visit. Older than this, the visitor waits for a fresh one (~0.5 s).
const DASHBOARD_STALE_MS = 10 * 60_000;
// Rows per page for the long tables (delay notes log, field usage "All" list).
const NOTES_PAGE_SIZE = 50;
const USAGE_PAGE_SIZE = 100;

export default async function DashboardPage({ searchParams }: { searchParams: DashboardSearchParams | Promise<DashboardSearchParams> }) {
  const user = await requireRole(...NOT_RSM);
  const sp = await searchParams;
  // Everything the page depends on: who is looking (and in which role) and every filter in the URL.
  const key = JSON.stringify([
    "dashboard",
    user.email ?? "",
    user.name ?? "",
    user.role,
    user.primaryRole,
    user.secondaryRole ?? "",
    user.personId ?? "",
    Object.entries(sp).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  // Older than DASHBOARD_CACHE_MS: shown at once and worked out again in the background (see page-cache.ts).
  return cachedRender(key, DASHBOARD_CACHE_MS, () => renderDashboard(user, sp), { staleMs: DASHBOARD_STALE_MS });
}

// Takes the login instead of reading it: it may run after the response, where cookies can't be read.
async function renderDashboard(user: Awaited<ReturnType<typeof requireRole>>, sp: DashboardSearchParams) {
  // Filter values: a multi-select sends ?x=a&x=b, links carry "a,b"; both are read as a list.
  const many = (k: string) => manyValues(sp[k] as string | string[] | undefined);
  const val = (k: string) => many(k).join(",");
  // Each login sees only its item types; IM/Admin/FO can switch SD cards / Rigs. There is no "All items"
  // view on the dashboard: with no choice yet it opens on the first type this login can see (SD cards).
  const type = typeParam(one(sp.type), user.role) || allowedTypes(user.role)[0] || "";
  const store = storeFor(user.role, type);
  // Rig view: the Rigs switch is on, or this login only sees rigs (QC, hardware).
  const rigView = type === "rig" || !canSeeType(user.role, "sd_card");
  // QC team performance shows whenever rigs are in view (All or Rigs).
  // Mobile view: tiles and breakdowns only (mobiles are not sent or received).
  const mobileView = type === "mobile";
  // Power bank view: same idea as Mobile — tiles and breakdowns only (power banks are not sent or received
  // through the rig/QC/hardware flow, they just move between IMs, FOs, IFOs and the internal team).
  const powerBankView = type === "power_bank";
  const showQc = canSeeType(user.role, "rig") && type !== "sd_card" && !mobileView && !powerBankView;
  const showAck = user.role === "admin" || user.role === "im";
  // Monthly report (all item types this login can see) needs its own full items/events read — fetched
  // alongside everything else below (not after it) so the two round trips overlap instead of stacking.
  const reportStore = storeForAll(user.role);
  // Two Promise.all calls instead of one: TypeScript only keeps each array's individual item types
  // (rather than collapsing them all into one shared type) for up to 10 elements — past that it widens
  // everything to a single blended type, which is why this is split in two. Both are started here,
  // before either is awaited, so they still run at the same time — this isn't a return to two round trips.
  const mainFetch = Promise.all([
    type === "rig" ? store.rigFleet() : store.list("items").then((items) => ({ items, hidden: 0, demos: 0 })),
    store.list("people"),
    store.list("hubs"),
    showQc ? store.list("qc_checks") : Promise.resolve([] as QcCheck[]),
    showQc ? store.list("hardware_updates") : Promise.resolve([] as HardwareUpdate[]),
    store.list("settings"),
    showAck ? store.list("acknowledgments") : Promise.resolve([] as Acknowledgment[]),
    getStore().list("delay_notes").catch(() => [] as DelayNote[]),
    // Logins + their roles, only needed to limit the QC team leaderboard below to actual QC-role people.
    showQc ? store.list("users").catch(() => [] as AppUser[]) : Promise.resolve([] as AppUser[]),
  ]);
  const reportFetch = Promise.all([
    reportStore.list("items"),
    reportStore.list("qc_checks").catch(() => [] as QcCheck[]),
    reportStore.list("hardware_updates").catch(() => [] as HardwareUpdate[]),
  ]);
  const [{ items, hidden, demos }, people, hubs, qcChecks, hardwareUpdates, settings, acknowledgments, delayNotes, users] =
    await mainFetch;
  const [allItems, allQc, allHw] = await reportFetch;
  const now = new Date();
  const reportFilter = pickFilter((k) => one(sp[`r${k}`]) || undefined, now);
  // What the page needs from the event history, read without loading it: counts and per-item lookups.
  const [facts, rigFacts, reportFacts, eventByIdForRoutes] = await Promise.all([
    loadEventFacts(store, now, 14),
    showQc ? loadRigFacts(store, items.filter((i) => i.item_type === "rig"), people) : undefined,
    loadMonthlyFacts(reportStore, reportFilter, hubs),
    // Each item's latest event (item.last_event_id), read by id.
    lastEventsFor(store, items),
  ]);
  const lastMove = lastMoveTimes(facts);

  // Admin-set override for the Broken tile's storage breakdown (see dashboard/actions.ts) — used
  // instead of the computed one when set, since broken cards often never had storage recorded.
  let brokenStorageOverride: { gb256: number; gb512: number } | undefined;
  try {
    const raw = settings.find((s) => s.key === "broken_storage")?.value;
    const parsed = raw ? JSON.parse(raw) : undefined;
    if (parsed && Number.isFinite(parsed.gb256) && Number.isFinite(parsed.gb512)) brokenStorageOverride = parsed;
  } catch {
    // Malformed stored value — fall back to the computed breakdown.
  }
  // Total cards the baseline adds on top of what's actually tracked (see brokenValue below) — passed
  // to the Fleet summary card so its Total / usable-vs-not split and SD card storage add up to the
  // same numbers as the Broken tile, instead of silently disagreeing with it.
  const brokenBaselineTotal = (brokenStorageOverride?.gb256 ?? 0) + (brokenStorageOverride?.gb512 ?? 0);

  // Same idea as the Broken tile's baseline, for Retired: a one-time starting count for items
  // retired before this system tracked them, added on top of the live retired count.
  let retiredBaseline: number | undefined;
  {
    const raw = settings.find((s) => s.key === "retired_baseline")?.value;
    const parsed = raw ? Number(raw) : undefined;
    if (parsed !== undefined && Number.isFinite(parsed)) retiredBaseline = parsed;
  }

  // Rig view: unknown rigs (no activity for more than NO_ACTIVITY_DAYS days), city-wise, with their reports.
  // Worked out twice on purpose: the first pass is free and tells us whether any rig is overdue at all, so
  // the reports table is only downloaded when it can change something. The second pass lets an audit report
  // count as activity, which takes a rig that has just been found off the list.
  const overdue = rigView && showQc ? inactiveRigs(items, lastMove, qcChecks, hardwareUpdates, now, NO_ACTIVITY_DAYS) : [];
  const rigReports = overdue.length ? await getStore().list("rig_reports").catch(() => []) : [];
  const unknownRigs = overdue.length
    ? inactiveRigs(items, lastMove, qcChecks, hardwareUpdates, now, NO_ACTIVITY_DAYS, rigReports)
    : [];
  const unknownHubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const unknownItem = new Map(items.map((i) => [i.item_id, i]));
  const unknownRows = unknownRigs.map((u) => {
    const it = unknownItem.get(u.item_id);
    const reps = rigReports.filter((r) => r.item_id === u.item_id);
    return {
      ...u,
      city: unknownHubCity.get(it?.current_hub ?? "") || it?.current_hub || "Not set",
      hub: hubs.find((h) => h.hub_id === it?.current_hub)?.name ?? (it?.current_hub || "—"),
      who: people.find((p) => p.person_id === u.holder)?.name ?? "",
      reports: reps.length,
      latest: reps.at(-1),
    };
  });
  const unknownCities = [...unknownRows.reduce((m, r) => m.set(r.city, (m.get(r.city) ?? 0) + 1), new Map<string, number>())].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const unknownCity = one(sp.ucity);
  const unknownShown = unknownRows.filter((r) => !unknownCity || r.city === unknownCity);
  // Big tables send one page of rows at a time (all rows made the dashboard 1.5–2.5 MB); totals use every row.
  const unknownPage = pageOf(unknownShown, sp.upage, 100);
  const unknownHref = (city: string) => {
    const q = new URLSearchParams({ type: "rig" });
    if (city) q.set("ucity", city);
    return `/dashboard?${q}#unknown`;
  };

  // Monthly report (all item types this login can see): ?rmonth=2026-10, default this month.
  // allItems/allEvents/allQc/allHw were already fetched above, alongside the main dashboard data.
  // Report filters: ?rfrom=2026-10-01&rto=2026-10-24&rperson=…&rcity=…&rtype=… (default: this month so far).
  const monthly = buildMonthlyReport({
    filter: reportFilter,
    items: allItems,
    facts: reportFacts,
    hubs,
    people,
    qcChecks: allQc,
    hardwareUpdates: allHw,
  });
  const reportKeep: Record<string, string> = {};
  for (const k of ["type", "empty", "acity", "arole"]) if (one(sp[k])) reportKeep[k] = one(sp[k]);

  const d = computeDashboard(items, facts, people, hubs, { hub: "", days: 14, now });
  // The hubs table has a stray "Internal team" row from an old import whose hub_id doesn't round-trip
  // through the URL cleanly (clicking it 404s at /dashboard/hub/[id]). Drop that broken row from the
  // tree, and add a clean "Internal" node in its place, built from items by status (with_internal)
  // rather than from a hub record — its own items and city are untouched everywhere else a hub is
  // picked. It links to /dashboard/hub/internal, which dashboard/hub/[id]/page.tsx special-cases to
  // render dashboard/hub/internal-view.tsx instead of looking up a hub.
  const isInternalTeamHub = (h: (typeof hubs)[number]) =>
    (h.name ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "") === "internalteam" ||
    (h.hub_id ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "") === "internalteam";
  const tree = buildHubTree(
    hubs.filter((h) => !isInternalTeamHub(h)),
    items,
  );
  const internalItems = items.filter((i) => i.status === "with_internal");
  if (internalItems.length > 0) {
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
    byStatus.with_internal = internalItems.length;
    const stats = { held: internalItems.length, inStock: 0, out: internalItems.length, byStatus };
    const internalNode: HubNode = {
      hub: { hub_id: "internal", name: "Internal", city: "", is_central: "false", active: "true", parent_hub: "" },
      children: [],
      owned: 0,
      own: stats,
      total: stats,
    };
    tree.push(internalNode);
    tree.sort((a, b) => b.total.held - a.total.held || a.hub.name.localeCompare(b.hub.name));
  }
  const showEmpty = one(sp.empty) === "1";
  const hiddenEmpty = countHidden(tree, false);
  const canHandle = HANDLER_ROLES.includes(user.role);
  // Only Abhishek Yadav may edit the Broken tile's "starting count" override (see dashboard/actions.ts;
  // this is just the UI hide — that action also checks server-side). No login email was given, so this
  // matches by name, the same way the action's own audit-log "byName" is computed.
  const myDisplayName = displayName(people, user.personId ?? "") || user.name || "";
  const canEditBrokenBaseline = myDisplayName.trim().toLowerCase() === "abhishek yadav";
  const activeHubs = hubs.filter((h) => h.active !== "false").length;

  const s = d.byStatus;
  const share = (v: number) => (d.total ? `${Math.round((v / d.total) * 100)}% of all items` : "");
  // Latest QC result per rig (rows are oldest first, so the last one wins).
  const latestQc = new Map<string, string>();
  for (const c of qcChecks) latestQc.set(c.item_id, c.qc_status);

  type Kpi = {
    label: string;
    value: number;
    hint: string;
    href: string;
    icon: IconName;
    color: string;
    cities?: { city: string; count: number; pct: number; href: string }[]; // city-wise list, opened from the tile
    citiesLabel?: string; // dropdown summary text for `cities`, default "City wise" — e.g. "Coming to" for In transit,
    // where "City wise" alone didn't say whether it meant where items currently are or where they're headed.
    routes?: { label: string; fullLabel: string; count: number; pct: number; href: string }[]; // From → To
    // breakdown (origin city → destination city), opened from the tile — see routesFor above. Used instead
    // of `cities` for In transit, where a destination-only list didn't say where items were moving FROM.
    routesLabel?: string; // dropdown summary text for `routes`, default "Routes"
    storage?: { storage: string; count: number; pct: number; href: string }[]; // SD card 256/512 GB breakdown, opened from the tile
    hubs?: { hub: string; count: number; pct: number; href: string }[]; // hub-wise breakdown, opened from the tile
    teams?: {
      label: string; // "Rig team" / "Productivity team"
      count: number;
      pct: number;
      href: string;
      cities: { city: string; count: number; pct: number; href: string }[]; // this team's items, by city of current_hub
      cardColor: { color: string; count: number; pct: number; href: string }[]; // this team's SD cards, by Green/Black
      cardStorage: { storage: string; count: number; pct: number; href: string }[]; // this team's SD cards, by 256/512 GB
    }[]; // Rig team / Productivity team breakdown, each split by city and by SD card colour, opened from the tile
    defn?: string; // one-line definition shown under the tile (e.g. what "Lost" vs "Broken" means)
    storageOverrideKey?: string; // settings key for an admin-editable manual override of `storage` (see dashboard/actions.ts)
    storageOverrideValue?: { gb256: number; gb512: number }; // current override, if any — prefills the edit form
    baselineKey?: string; // settings key for a simple one-number starting-count baseline (see setRetiredBaseline)
    baselineValue?: number; // current baseline, if any — prefills the edit form
    dupes?: { label: string; count: number; pct: number; href: string }[]; // "Unique" / "Duplicate" breakdown, opened from the tile
  };
  // City-wise count of items with a status (city of the hub the item is at), biggest first.
  const cityOfHub = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  // pct = share of that tile's items in the city (whole numbers, e.g. 42%).
  // `excludeHubs`: used only for "In stock" (see inStockValue below) so it doesn't double-count items
  // that are also shown under "With rig team" — those sit in_stock at the Rig/Productivity hub.
  // From → To breakdown for in-transit items: which city each item was sent FROM and which city it's
  // headed TO, using the item's last handover event (from_hub) and its current_hub (already the
  // DESTINATION the moment it's sent — see the "Coming to" note below). A plain destination-only city
  // list ("Coming to Bangalore (40)") didn't tell anyone where those items actually started from, so a
  // viewer couldn't picture the move — this pairs origin and destination into one readable row instead.
  // City names are shortened when long so the "City A → City B" row still fits on one line; the full
  // names are kept in the link's title (hover) and in the filtered inventory it opens.
  // Only each item's latest event is ever looked up here: keeping just those is much cheaper than a map of
  // the whole history (~350K rows).
  const shortCity = (name: string) => (name.length > 10 ? `${name.slice(0, 8)}…` : name);
  const routesFor = (status: Status | Status[]) => {
    const wanted = new Set<string>(Array.isArray(status) ? status : [status]);
    const count = new Map<string, { from: string; to: string; n: number }>();
    for (const i of items) {
      if (!wanted.has(i.status)) continue;
      const e = eventByIdForRoutes.get(i.last_event_id);
      const fromCity = (e && cityOfHub.get(e.from_hub)) || e?.from_hub || "Unknown";
      const toCity = cityOfHub.get(i.current_hub) || i.current_hub || "Not set";
      const key = `${fromCity}→${toCity}`;
      const row = count.get(key) ?? { from: fromCity, to: toCity, n: 0 };
      row.n += 1;
      count.set(key, row);
    }
    const all = [...count.values()];
    const total = all.reduce((t, r) => t + r.n, 0);
    return all
      .sort((a, b) => b.n - a.n || a.from.localeCompare(b.from))
      .map((r) => ({
        label: `${shortCity(r.from)} → ${shortCity(r.to)}`,
        fullLabel: `${r.from} → ${r.to}`,
        count: r.n,
        pct: total ? Math.round((r.n / total) * 100) : 0,
        href: inventory({ status: [...wanted].join(","), city: r.to.toLowerCase() }),
      }));
  };
  const citiesFor = (status: Status | Status[], onlyType?: string, excludeHubs?: Set<string>) => {
    const wanted = new Set<string>(Array.isArray(status) ? status : [status]);
    const count = new Map<string, number>();
    for (const i of items) {
      if (!wanted.has(i.status) || (onlyType && i.item_type !== onlyType) || excludeHubs?.has(i.current_hub)) continue;
      const c = cityOfHub.get(i.current_hub) || i.current_hub || "Not set";
      count.set(c, (count.get(c) ?? 0) + 1);
    }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([city, c], _, all) => {
        const total = all.reduce((t, [, v]) => t + v, 0);
        return {
          city,
          count: c,
          pct: total ? Math.round((c / total) * 100) : 0,
          href: inventory({ status: [...wanted].join(","), city: city.toLowerCase(), ...(onlyType && { type: onlyType }) }),
        };
      });
  };

  // SD card 256/512 GB breakdown for items with a status, biggest first (only item_type "sd_card").
  // `excludeHubs`: see citiesFor above — same reason.
  const storageFor = (status: Status | Status[], excludeHubs?: Set<string>) => {
    const wanted = new Set<string>(Array.isArray(status) ? status : [status]);
    const count = new Map<string, number>();
    for (const i of items) {
      if (i.item_type !== "sd_card" || !wanted.has(i.status) || excludeHubs?.has(i.current_hub)) continue;
      const storage = cardStorage(i.attributes);
      count.set(storage, (count.get(storage) ?? 0) + 1);
    }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([storage, c], _, all) => {
        const total = all.reduce((t, [, v]) => t + v, 0);
        return {
          storage,
          count: c,
          pct: total ? Math.round((c / total) * 100) : 0,
          href: inventory({ status: [...wanted].join(","), type: "sd_card", ...(storage !== "Unknown" && { storage }) }),
        };
      });
  };

  // A plain `i.item_type === "rig"` only matched that exact lowercase string, so a row saved with
  // different casing or stray whitespace ("Rig", "rig ", …) silently fell out of every rig count below
  // and the "Rigs" total undercounted by however many rows that happened to — this is why the total
  // showed 459 instead of the real 460. Normalizing here fixes every rig count on this page at once.
  const isRig = (i: Item) => i.item_type.trim().toLowerCase() === "rig";

  // City-wise count of rigs in a given RIG STATE (in_stock, transit, …). A rig state can come from more
  // than one raw status (e.g. "in_stock" = status in_stock not yet repaired, or status pending not yet QC
  // passed), so this re-runs rigState() per item rather than matching a simple status set like citiesFor.
  const citiesForRigState = (state: RigState, hrefStatuses: Status[]) => {
    const count = new Map<string, number>();
    for (const i of items) {
      if (!isRig(i) || rigState(i.status, latestQc.get(i.item_id)) !== state) continue;
      const c = cityOfHub.get(i.current_hub) || i.current_hub || "Not set";
      count.set(c, (count.get(c) ?? 0) + 1);
    }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([city, c], _, all) => {
        const total = all.reduce((t, [, v]) => t + v, 0);
        return {
          city,
          count: c,
          pct: total ? Math.round((c / total) * 100) : 0,
          href: inventory({ status: hrefStatuses.join(","), city: city.toLowerCase(), type: "rig" }),
        };
      });
  };

  // From → To breakdown for rigs in a given RIG STATE (same idea as routesFor above, but re-running
  // rigState() per item like citiesForRigState, so it only counts rigs and only this state).
  const routesForRigState = (state: RigState, hrefStatuses: Status[]) => {
    const count = new Map<string, { from: string; to: string; n: number }>();
    for (const i of items) {
      if (!isRig(i) || rigState(i.status, latestQc.get(i.item_id)) !== state) continue;
      const e = eventByIdForRoutes.get(i.last_event_id);
      const fromCity = (e && cityOfHub.get(e.from_hub)) || e?.from_hub || "Unknown";
      const toCity = cityOfHub.get(i.current_hub) || i.current_hub || "Not set";
      const key = `${fromCity}→${toCity}`;
      const row = count.get(key) ?? { from: fromCity, to: toCity, n: 0 };
      row.n += 1;
      count.set(key, row);
    }
    const all = [...count.values()];
    const total = all.reduce((t, r) => t + r.n, 0);
    return all
      .sort((a, b) => b.n - a.n || a.from.localeCompare(b.from))
      .map((r) => ({
        label: `${shortCity(r.from)} → ${shortCity(r.to)}`,
        fullLabel: `${r.from} → ${r.to}`,
        count: r.n,
        pct: total ? Math.round((r.n / total) * 100) : 0,
        href: inventory({ status: hrefStatuses.join(","), city: r.to.toLowerCase(), type: "rig" }),
      }));
  };

  // RIGS: one tile per rig state (see RIG_STATES in lib/rig-state.ts). Each opens Rig checks filtered to it.
  // Every rig tile below is built from this one deduplicated list (one entry per item_id) instead of the
  // raw `items` array directly: a row fetched twice by the underlying paginated read (two pages can
  // overlap when a write lands between them — see the OFFSET-pagination note in lib/store/supabase.ts)
  // would otherwise get counted twice everywhere below, which is exactly the kind of thing that makes
  // these tiles add up to more than the real "Rigs" total instead of matching it.
  const seenRigIds = new Set<string>();
  const rigItems = items.filter((i) => {
    if (!isRig(i)) return false;
    if (seenRigIds.has(i.item_id)) return false;
    seenRigIds.add(i.item_id);
    return true;
  });
  const rigCount = Object.fromEntries(RIG_STATES.map((k) => [k, 0])) as Record<RigState, number>;
  for (const i of rigItems) {
    const st = rigState(i.status, latestQc.get(i.item_id));
    rigCount[st] = (rigCount[st] ?? 0) + 1;
  }
  // RTD items specifically still on their way to the IM (repaired by hardware, status "pending" — not
  // yet received), as opposed to the "RTD" tile's total, which also counts ones already received
  // (status "in_stock") — see rigState()'s "rtd" case in lib/rig-state.ts.
  const rtdPendingCount = rigItems.filter(
    (i) => i.status === "pending" && latestQc.get(i.item_id) === "repaired",
  ).length;
  // Sent to hardware, not received by them yet. rigState() in lib/rig-state.ts deliberately still
  // folds this into the "hardware" state for every OTHER page that reads it (e.g. /rigs?state=hardware
  // needs both so hardware can see everything coming their way) — but on this dashboard, "With
  // hardware team" and "Hardware to receive" are now two separate, non-overlapping buckets: a rig only
  // moves into "With hardware team" once hardware has actually received it (status "with_hardware");
  // until then it shows only here, in "Hardware to receive".
  const hwPendingCount = rigItems.filter((i) => i.status === "pending_hardware").length;
  // rigCount["hardware"] above still includes pending_hardware (that's what rigState() returns for
  // both statuses) — subtract it back out so the dashboard tile shows received-only.
  rigCount.hardware = Math.max(0, rigCount.hardware - hwPendingCount);
  // Sent to an IM, not received yet. rigState()'s "pending" case deliberately falls back to "in_stock"
  // for a plain pending transfer (no QC repair, no QC pass involved) for every OTHER page that reads it —
  // but on this dashboard, "In stock" and "IM to receive" are now two separate, non-overlapping buckets:
  // a rig only moves into "In stock" once the IM has actually received it; until then it shows only here,
  // in "IM to receive".
  const imReceivePendingCount = rigItems.filter(
    (i) => i.status === "pending" && latestQc.get(i.item_id) !== "repaired" && latestQc.get(i.item_id) !== "pass",
  ).length;
  // rigCount["in_stock"] above still includes that plain-pending slice — subtract it back out so the
  // dashboard tile shows received-only.
  rigCount.in_stock = Math.max(0, rigCount.in_stock - imReceivePendingCount);
  // rigCount["rtd"] above still includes rtdPendingCount (repaired-but-not-yet-received) — subtract it
  // back out so the dashboard tile shows received-only, the same split as hardware and in_stock above.
  rigCount.rtd = Math.max(0, rigCount.rtd - rtdPendingCount);
  // Sent to QC, not received yet. rigState()'s "pending_qc" case folds this into "qc_pending" alongside
  // rigs QC has actually received (status "with_qc") — same double-count shape as the other three above.
  // Split it the same way so "QC pending" and "QC to receive" are non-overlapping too.
  const qcPendingReceiptCount = rigItems.filter((i) => i.status === "pending_qc").length;
  rigCount.qc_pending = Math.max(0, rigCount.qc_pending - qcPendingReceiptCount);
  const rigTotal = rigItems.length + hidden;
  const rigShare = (v: number) => (rigTotal ? `${Math.round((v / rigTotal) * 100)}% of all rigs` : "");
  const RIG_TILE: Record<(typeof RIG_STATES)[number], { icon: IconName; color: string; hint?: string }> = {
    in_stock: { icon: "check", color: "var(--series-3)", hint: "Received by the IM" },
    hardware: { icon: "wrench", color: "var(--series-1)", hint: "Received by hardware" },
    internal: { icon: "user", color: "var(--series-7)", hint: "Checked out to internal people" },
    fo: { icon: "user", color: "var(--series-2)", hint: "Checked out to an FO" },
    transit: { icon: "truck", color: "var(--series-4)", hint: "Sent by the IM to an IFO" },
    qc_pending: { icon: "shield", color: "var(--series-7)", hint: "Received by QC" },
    qc_pass: { icon: "check", color: "var(--series-3)", hint: "Passed by QC, sent to IM, not received yet" },
    qc_fail: { icon: "alert", color: "var(--warning)", hint: "QC marked Fail, not yet sent to hardware" },
    rtd: { icon: "send", color: "var(--series-3)", hint: "Repaired by hardware, received by the IM" },
    dead: { icon: "archive", color: "var(--text-muted)", hint: "Declared dead by hardware" },
    rnd: { icon: "wrench", color: "var(--series-7)", hint: "Moved to R&D by hardware" },
    rsm_pending: { icon: "send", color: "var(--series-4)", hint: "Demo rigs sent to an RSM, not received yet" },
    rsm: { icon: "user", color: "var(--series-2)", hint: "Demo rigs received by an RSM" },
  };
  const rigKpis: Kpi[] = RIG_STATES.map((k) => ({
    label: RIG_STATE_LABELS[k],
    value: rigCount[k],
    hint:
      k === "qc_pass"
        ? "Ready to head out"
        : k === "qc_fail"
          ? "With inventory"
          : rigCount[k]
            ? rigShare(rigCount[k])
            : (RIG_TILE[k].hint ?? ""),
    // "Dead / Retired" opens the Dead rigs page at its list of every retired rig (user 2026-12-23).
    href: k === "dead" ? "/rigs/retire#retired" : `/rigs?state=${k}`,
    icon: RIG_TILE[k].icon,
    color: RIG_TILE[k].color,
    // Rigs with field officers: city-wise list too, like SD cards and mobiles.
    ...(k === "fo" && { cities: citiesFor("with_fo", "rig") }),
    // In stock: city-wise too.
    ...(k === "in_stock" && { cities: citiesForRigState("in_stock", ["in_stock", "pending"]) }),
    // In transit: From → To routes, same as the overall "In transit" tile above, instead of a
    // destination-only city list — this says where each rig actually started from too.
    ...(k === "transit" && { routes: routesForRigState("transit", ["traveling"]), routesLabel: "Routes" }),
  }));
  // RTD breaks out further into "still on the way to the IM" vs "already received" — this tile is
  // just the first half, right after the combined RTD tile above.
  rigKpis.push({
    label: "Rtd (waiting to received by IM)",
    value: rtdPendingCount,
    hint: "Repaired by hardware, sent to IM, not received yet",
    href: "/rigs?state=rtd&rtdpending=1",
    icon: "send",
    color: "var(--series-4)",
  });
  // Every rig sent and not received yet, one tile per destination — IM, QC, hardware. ("To be received",
  // the combined admin-only version of these three, and "Hardware team (all)" / "Sanitization" were
  // removed — these replace it, broken out and visible to everyone who sees the rig tiles.)
  // Every rig with status "pending" is already accounted for by one of the three tiles above it
  // (RTD waiting, if hardware-repaired; QC passed, if QC-passed; this one, otherwise) — using the
  // narrower imReceivePendingCount here, instead of every status==="pending" rig, is what keeps this
  // tile from double-counting those other two.
  rigKpis.push({
    label: "IM to receive",
    value: imReceivePendingCount,
    hint: "Sent to an IM, not received yet",
    href: inventory({ type: "rig", status: "pending" }),
    icon: "inbox",
    color: "var(--series-4)",
  });
  rigKpis.push({
    label: "QC to receive",
    value: qcPendingReceiptCount,
    hint: "Sent to QC, not received yet",
    href: inventory({ type: "rig", status: "pending_qc" }),
    icon: "inbox",
    color: "var(--series-4)",
  });
  // Sent to hardware, hardware hasn't received it yet — the not-yet-received slice of "With hardware
  // team" (see hwPendingCount above), shown as its own tile so it's easy to see who still needs picking up.
  rigKpis.push({
    label: "Hardware to receive",
    value: hwPendingCount,
    hint: "Sent to hardware, not received yet",
    href: "/rigs?hwpending=1",
    icon: "inbox",
    color: "var(--series-4)",
  });

  // "With rig team": one tile, total of Rig team + Productivity team, with a dropdown breaking the two
  // out. The Rig team and the Productivity team are the same role and work out of the same hub — so
  // which one an item belongs to is decided by what was chosen on the SEND form each time (item.sub_team,
  // see lib/handover.ts's planSend), not by the person or the hub: the same person can send to either
  // team on different days, and both sub-teams receive items with status "with_rig" at the same hub.
  // Uses allItems (every type this login can see), not the type-scoped `items` above — an SD card with
  // status "with_rig" belongs to the rig/productivity team exactly like a rig does, and would otherwise
  // be invisible here whenever the dashboard is on the Rig tab (where `items` holds only rigs).
  // Every hub that counts as "Rig team" or "Productivity team" — there can be more than one, one per
  // city (e.g. "Rig team BLR" and "Rig team Delhi"); using only the first (as this used to) silently
  // dropped items sitting at every such hub but the first from this tile, and double-counted them under
  // plain "In stock" instead, which is why the Productivity team total could read lower than what's
  // actually in stock there.
  const rigHubObjs = rigTeamHubs(hubs);
  const prodHubObjs = productivityTeamHubs(hubs);
  const rigHubIds = new Set(rigHubObjs.map((h) => h.hub_id));
  const prodHubIds = new Set(prodHubObjs.map((h) => h.hub_id));
  const teamItemsFor = (which: "rig" | "productivity") =>
    allItems.filter((i) => {
      if (i.status === "with_rig") return (i.sub_team || "rig") === which;
      // In-stock items: which team they belong to now follows which hub they're physically sitting at —
      // any Rig team hub (any hub/name starting "Rig team") or any Productivity team hub (any hub/name
      // starting "Productivity team"), not a saved sub_team. An item in stock at a Rig team hub counts
      // under Rig team; at a Productivity team hub, under Productivity team.
      const hubIds = which === "rig" ? rigHubIds : prodHubIds;
      return i.status === "in_stock" && hubIds.has(i.current_hub);
    });
  const rigTeamItemsList = teamItemsFor("rig");
  const prodTeamItemsList = teamItemsFor("productivity");
  const rigTeamCount = rigTeamItemsList.length;
  const prodTeamCount = prodTeamItemsList.length;
  const teamTotal = rigTeamCount + prodTeamCount;
  // Items in_stock at any of either team's own hubs are already counted under "With rig team"
  // (teamItemsFor above) — exclude every one of those hubs from "In stock" so the tiles don't
  // double-count and sum to the true total.
  const teamHubIds = new Set<string>([...rigHubIds, ...prodHubIds]);
  const inStockValue = items.filter((i) => i.status === "in_stock" && !teamHubIds.has(i.current_hub)).length;
  // Links to Inventory, filtered to whichever hubs actually exist — the hub filter takes a
  // comma-separated list, so every city's stock shows even when a team spans several hubs.
  const teamHubIdList = [...teamHubIds].join(",");
  const teamHref = teamHubIdList
    ? inventory({ status: "with_rig,in_stock", hub: teamHubIdList })
    : inventory({ status: "with_rig" });
  // Rig team and Productivity team each get their own row with a total, and each one further splits
  // by city (the city of each item's current_hub — e.g. Bangalore). Every city count, under either
  // team, sums up to that team's count, and both teams' counts sum to teamTotal (the tile's value).
  const byCity = (list: typeof rigTeamItemsList) => {
    const count = new Map<string, number>();
    for (const i of list) {
      const c = cityOfHub.get(i.current_hub) || i.current_hub || "Not set";
      count.set(c, (count.get(c) ?? 0) + 1);
    }
    return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  // Each team's own city link narrows to just that team's hubs (there can be more than one — see
  // rigTeamHubs/productivityTeamHubs), not the other team's.
  const cityHrefFor = (hubIdList: string) => (city: string) =>
    hubIdList
      ? inventory({ status: "with_rig,in_stock", hub: hubIdList, city: city.toLowerCase() })
      : inventory({ status: "with_rig", city: city.toLowerCase() });
  // Green / Black breakdown of one team's SD cards (rigs have no card colour at all — see
  // cardColorOf above — so only that team's SD-card share counts here). No per-colour filter on
  // Inventory yet, so this opens the same list as that team's own row.
  // Declared before teamBreakdown below, which calls it on every item — a `const` used before its
  // own declaration throws "Cannot access before initialization" even though the call happens
  // inside a .map() that runs immediately, which is exactly what was crashing this page.
  const cardColorFor = (list: Item[], href: string) => {
    const count = new Map<string, number>();
    for (const i of list) {
      if (i.item_type !== "sd_card") continue;
      // Cards with no saved colour ("Unknown") are counted as Black here, so this breakdown only
      // ever shows Black and Green.
      const raw = cardColorOf(i.attributes);
      const c = raw === "Unknown" ? "Black" : raw;
      count.set(c, (count.get(c) ?? 0) + 1);
    }
    const all = [...count.entries()];
    const total = all.reduce((t, [, v]) => t + v, 0);
    return all
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([color, c]) => ({ color, count: c, pct: total ? Math.round((c / total) * 100) : 0, href }));
  };

  const teamBreakdown = (
    [
      ["Rig team", rigTeamCount, rigTeamItemsList, [...rigHubIds].join(",")],
      // Productivity team row hidden from the dashboard (user's request, 2026-12-12).
    ] as const
  ).map(([label, count, list, hubIdList]) => {
    const cityHref = cityHrefFor(hubIdList);
    const cities = byCity(list).map(([city, c]) => ({
      city,
      count: c,
      pct: count ? Math.round((c / count) * 100) : 0,
      href: cityHref(city),
    }));
    const href = hubIdList ? inventory({ status: "with_rig,in_stock", hub: hubIdList }) : teamHref;
    return {
      label,
      count,
      pct: teamTotal ? Math.round((count / teamTotal) * 100) : 0,
      href,
      // When every item in this team is in the same one city, the city row would just repeat the
      // team's own total (100%) — drop it rather than show the same number twice.
      cities: cities.length === 1 && cities[0].pct === 100 ? [] : cities,
      cardColor: cardColorFor(list, href),
      // 256 / 512 GB split of the same SD cards (user, 2026-12-20).
      cardStorage: (() => {
        const count = new Map<string, number>();
        for (const i of list) if (i.item_type === "sd_card") count.set(cardStorage(i.attributes), (count.get(cardStorage(i.attributes)) ?? 0) + 1);
        const total = [...count.values()].reduce((t, v) => t + v, 0);
        const rank = (x: string) => (x === "256 GB" ? 0 : x === "512 GB" ? 1 : 2);
        return [...count.entries()]
          .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
          .map(([storage, c]) => ({
            storage,
            count: c,
            pct: total ? Math.round((c / total) * 100) : 0,
            href: hubIdList
              ? inventory({ status: "with_rig,in_stock", hub: hubIdList, type: "sd_card", ...(storage !== "Unknown" && { storage }) })
              : inventory({ status: "with_rig", type: "sd_card", ...(storage !== "Unknown" && { storage }) }),
          }));
      })(),
    };
  });

  // The Broken tile's storage breakdown combines the admin's manual baseline (already-broken cards
  // that predate storage tracking, or were never scanned into the system) with the LIVE counts of
  // items actually recorded as broken (item_type sd_card, status damaged) — so scanning a card as
  // broken bumps the 256/512 numbers automatically, on top of the baseline, with no re-entry needed.
  const brokenReal = storageFor("damaged"); // real tracked sd_card items, by capacity (includes "Not set")
  const brokenReal256 = brokenReal.find((r) => r.storage === "256 GB")?.count ?? 0;
  const brokenReal512 = brokenReal.find((r) => r.storage === "512 GB")?.count ?? 0;
  const brokenRealOther = brokenReal.filter((r) => r.storage !== "256 GB" && r.storage !== "512 GB");
  const brokenBase256 = brokenStorageOverride?.gb256 ?? 0;
  const brokenBase512 = brokenStorageOverride?.gb512 ?? 0;
  const brokenCombined256 = brokenBase256 + brokenReal256;
  const brokenCombined512 = brokenBase512 + brokenReal512;
  const brokenCombinedTotal = brokenCombined256 + brokenCombined512 + brokenRealOther.reduce((t, r) => t + r.count, 0);
  const brokenStorageMerged = [
    {
      storage: "256 GB",
      count: brokenCombined256,
      pct: brokenCombinedTotal ? Math.round((brokenCombined256 / brokenCombinedTotal) * 100) : 0,
      href: inventory({ status: "damaged", type: "sd_card" }),
    },
    {
      storage: "512 GB",
      count: brokenCombined512,
      pct: brokenCombinedTotal ? Math.round((brokenCombined512 / brokenCombinedTotal) * 100) : 0,
      href: inventory({ status: "damaged", type: "sd_card" }),
    },
    ...brokenRealOther.map((r) => ({ ...r, pct: brokenCombinedTotal ? Math.round((r.count / brokenCombinedTotal) * 100) : 0 })),
  ].sort((a, b) => b.count - a.count);
  // Broken counts SD cards only (storageFor already excludes rigs) — not s.damaged, which would
  // also include any rig marked damaged. Once a baseline has been set, add it on top of the live count.
  const brokenSdOnly = brokenReal.reduce((t, r) => t + r.count, 0);
  const brokenValue = brokenStorageOverride ? brokenCombinedTotal : brokenSdOnly;
  // Retired SD cards, live (user, 2026-12-20). Each retired card counts once under "Unique". A split piece
  // ("<serial>-D<n>", any case) also counts under "Duplicate" when another card of the same family (its main
  // card or another piece) is retired too — e.g. main card + -D1 + -D2 retired = Unique 3, Duplicate 2.
  // A card retired twice is no longer counted as a duplicate. The tile shows Unique + Duplicate.
  const retiredSd = items.filter((i) => (i.item_type || "sd_card") === "sd_card" && i.status === "retired");
  const retiredBase = (id: string) => id.trim().toUpperCase().replace(/-D[0-9]+$/, "");
  const retiredFamilySize = new Map<string, number>();
  for (const i of retiredSd) retiredFamilySize.set(retiredBase(i.item_id), (retiredFamilySize.get(retiredBase(i.item_id)) ?? 0) + 1);
  const retiredUniqueCount = retiredSd.length;
  const retiredDuplicateCount = retiredSd.filter(
    (i) => /-D[0-9]+$/i.test(i.item_id.trim()) && (retiredFamilySize.get(retiredBase(i.item_id)) ?? 0) > 1,
  ).length;
  const retiredValue = retiredUniqueCount + retiredDuplicateCount;
  const retiredDupesTotal = retiredValue;
  const retiredDupes = [
    {
      label: "Unique",
      count: retiredUniqueCount,
      pct: retiredDupesTotal ? Math.round((retiredUniqueCount / retiredDupesTotal) * 100) : 0,
      href: "/retired",
    },
    {
      label: "Duplicate",
      count: retiredDuplicateCount,
      pct: retiredDupesTotal ? Math.round((retiredDuplicateCount / retiredDupesTotal) * 100) : 0,
      href: "/retired",
    },
  ];

  // SD CARDS (and the "All" view): unchanged.
  const sdKpis: Kpi[] = [
    {
      label: "In stock",
      value: inStockValue,
      hint: share(inStockValue),
      href: inventory({ status: "in_stock" }),
      icon: "check",
      color: "var(--series-3)",
      cities: citiesFor("in_stock", undefined, teamHubIds),
      storage: storageFor("in_stock", teamHubIds),
    },
    {
      label: "With field officers",
      value: s.with_fo,
      hint: share(s.with_fo),
      href: inventory({ status: "with_fo" }),
      icon: "user",
      color: "var(--series-2)",
      cities: citiesFor("with_fo"),
      storage: storageFor("with_fo"),
    },
    {
      label: "With rig team",
      value: teamTotal,
      hint: share(teamTotal),
      href: teamHref,
      icon: "database",
      color: "var(--series-7)",
      teams: teamBreakdown,
    },
    { label: "Internal", value: s.with_internal, hint: share(s.with_internal), href: inventory({ status: "with_internal" }), icon: "user", color: "var(--series-1)" },
    {
      label: "In transit",
      value: s.traveling + s.pending,
      hint: share(s.traveling + s.pending),
      href: "/transit",
      icon: "truck",
      color: "var(--series-4)",
      // Route breakdown (From → To), not a plain destination list: current_hub is set to the DESTINATION
      // hub the moment an item is sent (lib/handover.ts's planSend), before it's received, so a bare
      // city list here ("Coming to Bangalore (40)") only ever showed where items were headed — never
      // where they'd come from — and that's what made the split hard to read at a glance.
      routes: routesFor(["traveling", "pending"]),
      routesLabel: "Routes",
      storage: storageFor(["traveling", "pending"]),
    },
    {
      label: "Lost",
      value: s.lost,
      hint: share(s.lost),
      href: "/lost?status=lost",
      icon: "alert",
      color: "var(--critical)",
      cities: citiesFor("lost"),
      storage: storageFor("lost"),
      defn: "Can't be found — not with any person or hub, and location is unknown.",
    },
    {
      label: "Broken",
      value: brokenValue,
      hint: share(brokenValue),
      href: "/lost?status=damaged",
      icon: "alert",
      color: "var(--critical)",
      cities: citiesFor("damaged"),
      storage: brokenStorageOverride ? brokenStorageMerged : brokenReal,
      defn: "Physically damaged and unusable, but its location is known.",
      storageOverrideKey: "broken_storage",
      storageOverrideValue: brokenStorageOverride,
    },
    {
      label: "Retired",
      value: retiredValue,
      hint: share(retiredValue),
      href: "/retired",
      icon: "archive",
      color: "var(--text-muted)",
      // No "starting count" edit box on this tile anymore (removed per request) — retiredValue still
      // adds whatever baseline was set earlier (retiredBaseline, from settings), just not editable here.
      dupes: retiredDupes,
    },
  ];

  // Mobiles: the SD card tiles, without the rig team one (mobiles don't go to a rig team) — "Internal" is
  // included, mobiles do get handed to internal staff same as SD cards and rigs — and every tile opens
  // the Mobile list.
  // Broken mobiles: computed separately from the SD card Broken tile, which combines the admin's
  // SD-only "starting count" baseline with the live SD damaged count — neither of which has anything
  // to do with mobiles. Mobiles just get their own live count of item_type "mobile" + status "damaged".
  const mobileBrokenValue = items.filter((i) => i.item_type === "mobile" && i.status === "damaged").length;
  // Retired mobiles: a real live count, not the SD card tab's hardcoded 14 (11 unique + 3 duplicate —
  // that number, and its Unique/Duplicate breakdown, are specific to the SD card sheet's own manual
  // count and were otherwise being shown unchanged on the Mobile tab even with zero mobiles retired).
  const mobileRetiredValue = items.filter((i) => i.item_type === "mobile" && i.status === "retired").length;
  const mobileKpis: Kpi[] = [
    {
      label: "Total mobiles",
      value: d.total,
      hint: `${n(d.outCount)} in use · ${n(d.usable)} usable`,
      href: mobileList(),
      icon: "layers",
      color: "var(--series-1)",
    },
    ...sdKpis
      .filter((k) => k.label !== "With rig team")
      .map((k) => {
        const isBroken = k.label === "Broken";
        const isRetired = k.label === "Retired";
        // Same "?" vs "&" issue fixed on the Power Bank tab: k.href doesn't always already have a "?"
        // (e.g. "/retired", "/transit" don't; "/lost?status=lost" and inventory() links do), so blindly
        // appending "&type=mobile" could produce an invalid, 404-ing URL like "/retired&type=mobile".
        const withType = (href: string) => `${href}${href.includes("?") ? "&" : "?"}type=mobile`;
        return {
          ...k,
          href: withType(k.href),
          value: isBroken ? mobileBrokenValue : isRetired ? mobileRetiredValue : k.value,
          hint: isBroken
            ? share(mobileBrokenValue)
            : isRetired
              ? share(mobileRetiredValue)
              : k.hint.replace("of all items", "of all mobiles"),
          cities: k.cities?.map((c) => ({ ...c, href: withType(c.href) })),
          storage: undefined, // SD card capacity breakdown doesn't apply to mobiles
          // The SD-only "starting count" override box doesn't apply to mobiles either.
          storageOverrideKey: isBroken ? undefined : k.storageOverrideKey,
          storageOverrideValue: isBroken ? undefined : k.storageOverrideValue,
          // The SD card "Unique / Duplicate" retired breakdown is specific to the SD card sheet's own
          // tracking — mobiles have no equivalent, so this tile just shows the live count, no breakdown.
          dupes: isRetired ? undefined : k.dupes,
        };
      }),
  ];
  // Power banks: same shape as the mobile tiles, but pointed at the Power Bank list.
  const powerBankBrokenValue = items.filter((i) => i.item_type === "power_bank" && i.status === "damaged").length;
  const powerBankRetiredValue = items.filter((i) => i.item_type === "power_bank" && i.status === "retired").length;
  const powerBankKpis: Kpi[] = [
    {
      label: "Total power banks",
      value: d.total,
      hint: `${n(d.outCount)} in use · ${n(d.usable)} usable`,
      href: powerBankList(),
      icon: "layers",
      color: "var(--series-1)",
    },
    ...sdKpis
      // "Broken" removed from the power bank tab per request: this tile has no equivalent meaning here
      // and was left showing a 0 with no real breakdown.
      .filter((k) => k.label !== "With rig team" && k.label !== "Internal" && k.label !== "Broken")
      .map((k) => {
        const isRetired = k.label === "Retired";
        // k.href may or may not already have a "?" (e.g. "/retired" and "/transit" don't; "/lost?status=lost"
        // and inventory() links do) — blindly appending "&type=power_bank" to one with no "?" yet produced
        // an invalid URL like "/retired&type=power_bank" (the whole thing read as one literal path, which
        // 404s), instead of the intended "/retired?type=power_bank". This is why clicking "Retired" from
        // the Power Bank tab didn't open the retired-items page.
        const withType = (href: string) => `${href}${href.includes("?") ? "&" : "?"}type=power_bank`;
        return {
          ...k,
          href: withType(k.href),
          value: isRetired ? powerBankRetiredValue : k.value,
          hint: isRetired ? share(powerBankRetiredValue) : k.hint.replace("of all items", "of all power banks"),
          cities: k.cities?.map((c) => ({ ...c, href: withType(c.href) })),
          storage: undefined, // SD card capacity breakdown doesn't apply to power banks
          storageOverrideKey: k.storageOverrideKey,
          storageOverrideValue: k.storageOverrideValue,
          // The SD card "Unique / Duplicate" retired breakdown is specific to the SD card sheet's own
          // tracking — power banks have no equivalent, so this tile just shows the live count, no breakdown.
          dupes: isRetired ? undefined : k.dupes,
        };
      }),
  ];
  const kpis = rigView ? rigKpis : mobileView ? mobileKpis : powerBankView ? powerBankKpis : sdKpis;

  // Bars: one series, one colour. Every bar opens the matching list or hub.
  const statusRows = STATUS_ORDER.filter((st) => s[st] > 0)
    .sort((a, b) => s[b] - s[a])
    .map((st) => ({
      key: st,
      label: STATUS_LABELS[st],
      value: s[st],
      href: inventory({ status: st, ...(mobileView && { type: "mobile" }), ...(powerBankView && { type: "power_bank" }) }),
      tip: `${STATUS_LABELS[st]}\n${n(s[st])} items (${((s[st] / Math.max(1, d.total)) * 100).toFixed(1)}%)`,
    }));

  const byHub = d.hubs.filter((h) => h.held > 0);
  const hubRows = byHub.slice(0, HUB_BARS).map((h) => ({
    key: h.hub_id,
    label: h.name,
    value: h.held,
    href: `/dashboard/hub/${h.hub_id}`,
    tip: `${h.name}\n${n(h.held)} items\n${n(h.byStatus.in_stock)} in stock`,
  }));
  const rest = byHub.slice(HUB_BARS);
  if (rest.length) {
    const total = rest.reduce((sum, h) => sum + h.held, 0);
    hubRows.push({ key: "other", label: `${rest.length} other hubs`, value: total, href: "/inventory", tip: `${rest.length} other hubs\n${n(total)} items` });
  }

  // Needs attention: one row per person (FO, IFO, rig team, IM) or hub holding items for more than
  // LATE_AFTER_HOURS, oldest first, then lost / damaged items. Every name is listed.
  const howLong = (hours: number) => (hours < 48 ? `${Math.floor(hours)} hours` : `${Math.floor(hours / 24)} days`);
  const attention: Attention[] = [];
  const seen = new Set<string>();

  // City of a hub (its City column, or its name when City is blank), and the cities where a person's items are.
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const holderCities = new Map<string, Set<string>>();
  for (const i of items) {
    if (!i.current_holder || i.status === "in_stock") continue;
    const set = holderCities.get(i.current_holder) ?? new Set<string>();
    set.add(hubCity.get(i.current_hub) ?? i.current_hub);
    holderCities.set(i.current_holder, set);
  }
  const personHub = new Map(people.map((p) => [p.person_id, p.hub]));

  // Who sent the items: the sender on each item's latest handover. Several senders → the most items first.
  const eventById = eventByIdForRoutes; // same lookups: each item's latest event
  const personName = new Map(people.map((p) => [p.person_id, p.name]));
  const senders = (list: typeof items) => {
    const count = new Map<string, number>();
    for (const i of list) {
      const e = eventById.get(i.last_event_id);
      const who = (e?.from_person || personName.get(e?.from_id ?? "") || e?.from_id || "").trim();
      if (who) count.set(who, (count.get(who) ?? 0) + 1);
    }
    const sorted = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (sorted.length === 0) return "—";
    if (sorted.length === 1) return sorted[0][0];
    const shown = sorted.slice(0, 3).map(([who, c]) => `${who} (${c})`).join(", ");
    return sorted.length > 3 ? `${shown} +${sorted.length - 3} more` : shown;
  };
  // Hours since each item's last movement (send, receive, correction), as in the LATE_AFTER_HOURS rule.
  const hoursOut = (i: (typeof items)[number]) => {
    const t = lastMove.get(i.item_id) ?? Date.parse(i.updated_at);
    return Number.isNaN(t) ? 0 : Math.max(0, (now.getTime() - t) / 3_600_000);
  };
  const isLate = (i: (typeof items)[number]) => hoursOut(i) > LATE_AFTER_HOURS;
  // Only the LATE items of a person or hub (out for more than LATE_AFTER_HOURS): their senders and cities.
  const lateWith = (id: string, status: Status) => items.filter((i) => i.current_holder === id && i.status === status && isLate(i));
  const sentToPerson = (id: string, status: Status) => senders(lateWith(id, status));
  const sentToHub = (hubId: string) => senders(items.filter((i) => i.status === "pending" && i.current_hub === hubId && isLate(i)));
  const cityOfPerson = (id: string, status: Status) => {
    const late = [...new Set(lateWith(id, status).map((i) => hubCity.get(i.current_hub) ?? i.current_hub))].filter(Boolean);
    if (late.length) return late.sort().join(", ");
    const set = holderCities.get(id);
    if (set && set.size) return [...set].filter(Boolean).sort().join(", ");
    const hub = personHub.get(id);
    return hub ? (hubCity.get(hub) ?? hub) : "—";
  };

  for (const g of d.late) {
    seen.add(g.key);
    if (g.kind === "pending") {
      attention.push({
        key: `late-pending-${g.key}`,
        person: g.label,
        role: "Hub",
        city: hubCity.get(g.key) ?? g.key,
        sentBy: sentToHub(g.key),
        items: g.count,
        hours: g.oldestHours,
        outFor: howLong(g.oldestHours),
        issue: "Sent, not received",
        href: `/handover/receive?${new URLSearchParams({ hub: g.key })}`,
        tone: "warning",
        late: items.filter((i) => i.status === "pending" && i.current_hub === g.key && isLate(i)),
      });
    } else {
      attention.push({
        key: `late-${g.kind}-${g.key}`,
        person: g.label,
        role: g.kind === "fo" ? "FO" : "IFO",
        city: cityOfPerson(g.key, g.kind === "fo" ? "with_fo" : "traveling"),
        sentBy: sentToPerson(g.key, g.kind === "fo" ? "with_fo" : "traveling"),
        items: g.count,
        hours: g.oldestHours,
        outFor: howLong(g.oldestHours),
        issue: g.kind === "fo" ? "Not returned" : "Not arrived",
        href: inventory({ holder: g.key, status: g.kind === "fo" ? "with_fo" : "traveling" }),
        tone: "warning",
        late: lateWith(g.key, g.kind === "fo" ? "with_fo" : "traveling"),
      });
    }
  }

  // Rig team and internal team: items still with them for more than LATE_AFTER_HOURS since their last
  // movement (same rule as FO / IFO). IMs are not listed here: items sent to an IM and not received yet are
  // already the hub's "Sent, not received" row, and items in stock with an IM are not out.
  const heldBy = new Map<string, { status: Status; count: number; hours: number }>();
  for (const i of items) {
    if (i.status !== "with_rig" && i.status !== "with_internal") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= LATE_AFTER_HOURS) continue;
    const g = heldBy.get(i.current_holder) ?? { status: i.status, count: 0, hours: 0 };
    g.count++;
    g.hours = Math.max(g.hours, hours);
    heldBy.set(i.current_holder, g);
  }
  for (const [personId, g] of heldBy) {
    const person = people.find((p) => p.person_id === personId);
    attention.push({
      key: `late-held-${personId}`,
      person: person?.name ?? personId,
      role: person ? ROLE_LABELS[person.role] : g.status === "with_rig" ? "Rig team" : "Internal",
      city: cityOfPerson(personId, g.status),
      sentBy: sentToPerson(personId, g.status),
      items: g.count,
      hours: g.hours,
      outFor: howLong(g.hours),
      issue: "Not returned",
      href: inventory({ holder: personId, status: g.status }),
      tone: "warning",
      late: lateWith(personId, g.status),
    });
  }

  // Demo rigs with an RSM (lib/rsm.ts): sent but not received after LATE_AFTER_HOURS, or held over
  // LONG_HELD_DAYS. Same rows as the /attention page (lib/attention.ts).
  const rsmGroups = new Map<string, { personId: string; status: Status; list: typeof items; hours: number }>();
  for (const i of items) {
    if (i.status !== "pending_rsm" && i.status !== "with_rsm") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= (i.status === "with_rsm" ? LONG_HELD_DAYS * 24 : LATE_AFTER_HOURS)) continue;
    const key = `${i.status}|${i.current_holder}`;
    const g = rsmGroups.get(key) ?? { personId: i.current_holder, status: i.status, list: [], hours: 0 };
    g.list.push(i);
    g.hours = Math.max(g.hours, hours);
    rsmGroups.set(key, g);
  }
  for (const g of rsmGroups.values()) {
    const person = people.find((p) => p.person_id === g.personId);
    attention.push({
      key: `late-rsm-${g.status}-${g.personId}`,
      person: person?.name ?? g.personId,
      role: ROLE_LABELS.rsm,
      city: cityOfPerson(g.personId, g.status),
      sentBy: senders(g.list),
      items: g.list.length,
      hours: g.hours,
      outFor: howLong(g.hours),
      issue: g.status === "pending_rsm" ? "Demo rig sent, not received" : `Demo rig held over ${LONG_HELD_DAYS} days`,
      href: inventory({ holder: g.personId, status: g.status }),
      tone: "warning",
      late: g.list,
    });
  }

  // Hardware team: QC-failed rigs sitting with a hardware-team person for more than LATE_AFTER_HOURS
  // without being sent back to an IM (repaired or not) — the handoff the hardware team owes the IM team.
  // Same rule as the Rig/Internal block above, just on status "with_hardware".
  const heldByHardware = new Map<string, { count: number; hours: number }>();
  for (const i of items) {
    if (i.status !== "with_hardware") continue;
    if (!i.current_holder || seen.has(i.current_holder)) continue;
    const hours = hoursOut(i);
    if (hours <= LATE_AFTER_HOURS) continue;
    const g = heldByHardware.get(i.current_holder) ?? { count: 0, hours: 0 };
    g.count++;
    g.hours = Math.max(g.hours, hours);
    heldByHardware.set(i.current_holder, g);
  }
  for (const [personId, g] of heldByHardware) {
    const person = people.find((p) => p.person_id === personId);
    attention.push({
      key: `late-hardware-${personId}`,
      person: person?.name ?? personId,
      role: person ? ROLE_LABELS[person.role] : "Hardware",
      city: cityOfPerson(personId, "with_hardware"),
      sentBy: sentToPerson(personId, "with_hardware"),
      items: g.count,
      hours: g.hours,
      outFor: howLong(g.hours),
      issue: "Not sent to IM",
      href: inventory({ holder: personId, status: "with_hardware" }),
      tone: "warning",
      late: lateWith(personId, "with_hardware"),
    });
  }

  // Longest out first. Lost / damaged rows have no time, so they go last.
  attention.sort((a, b) => (b.hours ?? -1) - (a.hours ?? -1) || b.items - a.items);

  // One row per delayed card: every item out for more than LATE_AFTER_HOURS, oldest first.
  const TYPE_NAME: Record<string, string> = { sd_card: "SD card", rig: "Rig", mobile: "Mobile" };
  const delayed = attention
    .flatMap((a) =>
      (a.late ?? []).map((i) => {
        const e = eventById.get(i.last_event_id);
        const sentAt = lastMove.get(i.item_id) ?? Date.parse(i.updated_at);
        return {
          id: i.item_id,
          type: TYPE_NAME[i.item_type] ?? i.item_type,
          person: a.person,
          role: a.role,
          city: hubCity.get(i.current_hub) ?? i.current_hub,
          sentBy: (e?.from_person || personName.get(e?.from_id ?? "") || e?.from_id || "—").trim() || "—",
          sentOn: Number.isNaN(sentAt) ? "—" : istDay(sentAt),
          sentAt: Number.isNaN(sentAt) ? "—" : formatIst(new Date(sentAt).toISOString()),
          status: STATUS_LABELS[i.status] ?? i.status,
          hours: hoursOut(i),
          issue: a.issue,
          href: a.href,
        };
      }),
    )
    .sort((x, y) => y.hours - x.hours || x.id.localeCompare(y.id));

  // Filter by cities and roles (several allowed, comma separated: ?acity=Bangalore,Pune&arole=FO,IFO).
  // City list: every hub's city, not just the ones with a delayed item right now — otherwise a city with
  // nothing currently delayed (e.g. Indore) never shows up as a choice at all.
  const cityOptions = [...new Set([...hubCity.values(), ...delayed.map((r) => r.city)].filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
  const roleOptions = [...new Set(delayed.map((r) => r.role).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const listParam = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
  const cityFilter = listParam(one(sp.acity));
  const roleFilter = listParam(one(sp.arole));
  // Same type, person, role, city, sender and send date → one row with a Count. Oldest first.
  const groups = new Map<string, (typeof delayed)[number] & { count: number; key: string; items: (typeof delayed)[number][] }>();
  for (const r of delayed) {
    if (!((cityFilter.length === 0 || cityFilter.includes(r.city)) && (roleFilter.length === 0 || roleFilter.includes(r.role)))) continue;
    const k = [r.type, r.person, r.role, r.city, r.sentBy, r.sentOn, r.issue].join("|");
    const g = groups.get(k);
    if (g) {
      g.count++;
      g.hours = Math.max(g.hours, r.hours);
      g.items.push(r);
    } else groups.set(k, { ...r, count: 1, key: k, items: [r] });
  }
  const shownDelayed = [...groups.values()].sort((x, y) => y.hours - x.hours || y.count - x.count);
  // Click a row: only that row's delayed items, with their details (?adetail=<row>), shown under the table.
  const detailKey = one(sp.adetail);
  const detailRow = shownDelayed.find((g) => g.key === detailKey);
  const delayedPage = pageOf(shownDelayed, sp.apage, 100);
  const attentionKeep: Record<string, string> = {};
  for (const k of ["type", "empty", "acity", "arole", ...MOVE_KEYS, ...EXTRA_KEYS]) if (val(k)) attentionKeep[k] = val(k);
  const detailHref = (key: string) => `/dashboard?${new URLSearchParams({ ...attentionKeep, adetail: key })}#delayed-items`;
  const closeDetailHref = `/dashboard?${new URLSearchParams(attentionKeep)}#attention`;

  // Notes left against individual delayed cards (see dashboard/actions.ts addDelayNote), newest first.
  const delayNoteLog = delayNotes.slice().sort((a, b) => Date.parse(b.recorded_at || "0") - Date.parse(a.recorded_at || "0"));
  // Latest note per item_id, for the inline "Note" column on the Needs attention table below —
  // delayNoteLog is already newest-first, so the first one seen per item wins.
  // Only notes from each item's current hold (an older note belongs to an earlier send).
  const latestNoteByItem = currentHoldNotes(delayNoteLog, shownDelayed.flatMap((g) => g.items), now);
  // Only one page of the notes log is sent to the browser (it had 1,000+ rows).
  const notesPage = pageOf(delayNoteLog, sp.dnpage, NOTES_PAGE_SIZE);
  // "Moved per day" and "Moved per hour of day": each has its own Items, Person, City and Role filters, and
  // several values can be ticked in each (?mperson=a&mperson=b, kept in links as "a,b"). Items: empty = all
  // the types this login can see. Default range: the last 14 days.
  const typeOptions = allowedTypes(user.role).map((t) => ({ id: t as string, label: TYPE_LABELS[t] ?? t }));
  const pickTypes = (k: string) => many(k).filter((t) => typeOptions.some((o) => o.id === t));
  // The store limited to the chosen item types (empty = every type this login can see).
  const storeForChosen = (chosen: string[]) => {
    const list = chosen.length ? chosen : typeOptions.map((t) => t.id);
    return list.length === 1 && list[0] === type ? store : getStore().forTypes(list);
  };
  const typesTitle = (chosen: string[]) =>
    chosen.length === 0 || chosen.length === typeOptions.length
      ? "All items"
      : typeOptions.filter((t) => chosen.includes(t.id)).map((t) => t.label).join(" + ");

  const moveTypes = pickTypes("mtype");
  const movePerson = many("mperson");
  const moveCity = many("mcity");
  const moveRole = many("mrole");
  const moveRange = pickRange(one(sp.mfrom), one(sp.mto), now, 14);

  const hourTypes = pickTypes("htype");
  const hourPerson = many("hperson");
  const hourCity = many("hcity");
  const hourRole = many("hrole");
  const hourRange = pickRange(one(sp.hfrom), one(sp.hto), now, 14);

  // Field usage (most / least / never used on field): ?ufrom=&uto=&ucity=&uperson=&umodel=&uout=1. Default: last 30 days.
  const usageRange = pickRange(one(sp.ufrom), one(sp.uto), now, 30, 366);
  const usageCity = many("ucity");
  const usagePerson = many("uperson");
  const usageModel = many("umodel");
  const usageOut = one(sp.uout) === "1";

  // Independent reads (all counted in the database), fetched together instead of one after the other.
  const moveStore = storeForChosen(moveTypes);
  const hourStore = storeForChosen(hourTypes);
  const pbSelected = powerBankView ? one(sp.pb) : "";
  // Both charts offer the same filter choices when they show the same items and days (the default): count once.
  const moveOptionsRead = moveFilterOptions(moveStore, hubs, people, moveRange);
  const sameChoices =
    [...moveTypes].sort().join() === [...hourTypes].sort().join() &&
    moveRange.from === hourRange.from &&
    moveRange.to === hourRange.to;
  const [movedDays, moveOptions, movedHours, hourOptions, usage, usageOptions, pbEvents] = await Promise.all([
    dailyMoves(moveStore, hubs, moveRange, { person: movePerson, city: moveCity, role: moveRole }, people),
    moveOptionsRead,
    hourlyMoves(hourStore, hubs, hourRange, { person: hourPerson, city: hourCity, role: hourRole }, people),
    sameChoices ? moveOptionsRead : moveFilterOptions(hourStore, hubs, people, hourRange),
    fieldUsage(store, items, hubs, people, usageRange, { city: usageCity, person: usagePerson, model: usageModel, includeOut: usageOut }, now),
    usageFilterOptions(store, items, hubs, people),
    // Power bank view: the chosen power bank's history, oldest first.
    pbSelected ? store.events({ itemIds: [pbSelected], byTime: true }) : Promise.resolve([]),
  ]);
  const moveKeep: Record<string, string> = {};
  for (const k of ["type", "acity", "arole", "empty", ...EXTRA_KEYS]) if (val(k)) moveKeep[k] = val(k);

  const usageKeep: Record<string, string> = {};
  for (const k of ["type", "empty", "acity", "arole", ...MOVE_KEYS, ...HOURLY_KEYS]) if (val(k)) usageKeep[k] = val(k);

  const hourKeep: Record<string, string> = {};
  for (const k of ["type", "empty", "acity", "arole", ...MOVE_KEYS, "ufrom", "uto", "ucity", "uperson", "umodel", "uout"])
    if (val(k)) hourKeep[k] = val(k);

  const keepParams: Record<string, string> = {};
  if (one(sp.type)) keepParams.type = one(sp.type);
  if (showEmpty) keepParams.empty = "1";
  for (const k of [...MOVE_KEYS, ...EXTRA_KEYS]) if (val(k)) keepParams[k] = val(k);

  // QC team leaderboard date filter (Rig dashboard): "" means no filter, show all-time.
  const qcFrom = one(sp.qcfrom);
  const qcTo = one(sp.qcto);
  const qcKeep: Record<string, string> = { ...keepParams };

  // Sanitization table filter (Rig dashboard): "" = all, "yes" or "no" narrows the table to that result.
  const sanRaw = one(sp.san);
  const san = sanRaw === "yes" || sanRaw === "no" ? sanRaw : "";
  const sanKeep: Record<string, string> = { ...keepParams };

  // Acknowledgements chart: grouped by city (default), by FO/IFO role, by day sent, or by hour of day sent.
  const ackBy =
    one(sp.ackBy) === "role" ? "role" : one(sp.ackBy) === "day" ? "day" : one(sp.ackBy) === "hour" ? "hour" : "city";
  const ackFrom = one(sp.ackFrom); // YYYY-MM-DD, inclusive
  const ackTo = one(sp.ackTo); // YYYY-MM-DD, inclusive
  const ackCity = one(sp.ackCity); // narrows to recipients in this one city, on top of everything else
  const ackCityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const ackPersonHub = new Map(people.map((p) => [p.person_id, p.hub]));
  // Every hub's city, not just cities that already have a person assigned — a hub with no FO/IFO
  // assigned yet (e.g. a newly added city like Indore) still needs to show up as a filter option,
  // even though it will read "No acknowledgments recorded yet" until someone is added there.
  const ackCities = [...new Set(hubs.map((h) => (h.city || h.name || h.hub_id).trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
  const ackInRange = acknowledgments.filter((a) => {
    const t = Date.parse(a.created_at || "");
    if (Number.isNaN(t)) return true; // keep undated rows rather than silently dropping them
    if (ackFrom && t < Date.parse(`${ackFrom}T00:00:00+05:30`)) return false;
    if (ackTo && t > Date.parse(`${ackTo}T23:59:59+05:30`)) return false;
    if (ackCity && ackCityOf.get(ackPersonHub.get(a.to_id) ?? "") !== ackCity) return false;
    return true;
  });
  // Narrows to just FO, IFO or Internal recipients, on top of the date range, city and either grouping.
  const ackRole =
    one(sp.ackRole) === "fo" || one(sp.ackRole) === "ifo" || one(sp.ackRole) === "internal"
      ? (one(sp.ackRole) as "fo" | "ifo" | "internal")
      : "";
  const ackBuckets =
    ackBy === "role"
      ? ackByRole(ackInRange, people, ackRole)
      : ackBy === "day"
        ? ackByDay(ackInRange, people, ackRole)
        : ackBy === "hour"
          ? ackByHour(ackInRange, people, ackRole)
          : ackByCity(ackInRange, people, hubs, ackRole);
  const ackBase = { ...keepParams, ...(ackFrom && { ackFrom }), ...(ackTo && { ackTo }), ...(ackCity && { ackCity }) }; // no ackBy/ackRole — each link below adds its own
  const ackParams = { ...ackBase, ...(ackRole && { ackRole }) };
  const ackHref = (by: "city" | "role" | "day" | "hour") =>
    `/dashboard?${new URLSearchParams({ ...ackParams, ...(by !== "city" && { ackBy: by }) })}#acknowledgements`;
  // Average time to acknowledge, over the same filtered range/role as the chart above — formatted
  // ("42m", "2h 15m") since that's the only thing a display prop like this is used for.
  const ackAvgMinutes = ackAvgResponseMinutes(ackInRange, people, ackRole);
  const avgResponse = ackAvgMinutes === null ? "—" : formatResponseMinutes(ackAvgMinutes);
  const ackRoleHref = (role: "" | "fo" | "ifo" | "internal") =>
    `/dashboard?${new URLSearchParams({ ...ackBase, ...(ackBy !== "city" && { ackBy }), ...(role && { ackRole: role }) })}#acknowledgements`;
  // Hidden fields the date-range filter form must carry so it doesn't lose the other dashboard filters or the current grouping/role.
  // ackCity is NOT included here — it's its own <select> inside that same form, not a hidden field.
  // "Clear filters" drops the date range AND the city together (role has its own "All" chip to reset).
  const ackHidden = { ...keepParams, ...(ackBy !== "city" && { ackBy }), ...(ackRole && { ackRole }) };
  const ackClearHref = `/dashboard?${new URLSearchParams(ackHidden)}#acknowledgements`;

  // Who has items: longest out first, then most items.
  const holdersSorted = [...d.holders].sort(
    (a, b) => (b.oldestDays ?? -1) - (a.oldestDays ?? -1) || b.count - a.count || a.name.localeCompare(b.name),
  );
  const holdersTotal = d.holders.reduce((total, holder) => total + holder.count, 0);

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <div className={styles.top}>
          <div className={styles.brand}>
            <span className={styles.brandIcon}>
              <Icon name="layers" size={26} />
            </span>
            <div>
              <h1>Inventory Dashboard</h1>
              <p className={styles.subtitle}>
                {n(d.total + hidden)} {mobileView ? "mobiles" : powerBankView ? "power banks" : "items"} · {activeHubs} hubs · the latest known position of every item
              </p>
            </div>
          </div>
          <div className={styles.actions}>
            {/* Primary / secondary role switch, in the top bar. */}
            <RoleSwitch role={user.role} primaryRole={user.primaryRole} secondaryRole={user.secondaryRole} back="/dashboard" />
            {canHandle && (
              <>
                <Link href="/handover/send" className={`${styles.btn} ${styles.btnPrimary}`}>
                  <Icon name="send" size={16} /> Send items
                </Link>
                <Link href="/handover/receive" className={styles.btn}>
                  <Icon name="inbox" size={16} /> Receive items
                </Link>
              </>
            )}
            <Link href="/dashboard" className={styles.btn} title="Reload the latest numbers">
              <Icon name="refresh" size={16} /> Refresh
            </Link>
          </div>
        </div>

        <nav className={styles.tabs} aria-label="Sections">
          <span className={`${styles.tab} ${styles.tabOn}`} aria-current="page">
            Overview
          </span>
          <Link href="/dashboard/analytics" className={styles.tab}>
            Analytics
          </Link>
          <Link href="/dashboard/headcount" className={styles.tab}>
            Headcount
          </Link>
          <Link href="/dashboard/events" className={styles.tab}>
            Events
          </Link>
          {INVENTORY_ROLES.includes(user.role) && (
            <Link href="/inventory" className={styles.tab}>
              Inventory
            </Link>
          )}
          <Link href="/handover/receipts" className={styles.tab}>
            Receipts
          </Link>
          {(user.role === "admin" || user.role === "im" || user.role === "rig") && (
            <Link href="/sd-details" className={styles.tab}>
              SD card details
            </Link>
          )}
          {user.role === "admin" && (
            <Link href="/admin/hubs" className={styles.tab}>
              Hubs
            </Link>
          )}
          <Link href="/dashboard/hub-overview" className={styles.tab}>
            Hub overview
          </Link>
          <Link href="/" className={styles.tab}>
            Home
          </Link>
        </nav>

        <FilterForm action="/inventory" role="search" className={styles.search}>
          <Icon name="search" size={18} />
          <input name="q" placeholder="Find an item by serial, prism no., brand or model" aria-label="Find an item" />
        </FilterForm>

        <TypeSwitch role={user.role} current={type} path="/dashboard" includeAll={false} />

        {/* Mobiles: no fleet breakdown card; the tiles below start with the total. */}
        {!mobileView && !powerBankView && (
          <SummaryKpis
            d={d}
            items={items}
            rigView={rigView}
            demoCount={type === "rig" ? demos : undefined}
            hiddenDemos={hidden}
            attentionHref={`/dashboard${rigView ? "?type=rig" : ""}#attention`}
            baselineTotal={rigView ? undefined : brokenBaselineTotal + (retiredBaseline ?? 0)}
            baselineStorage={rigView ? undefined : brokenStorageOverride}
            brokenCount={rigView ? undefined : brokenValue}
            retiredCount={rigView ? undefined : retiredUniqueCount}
          />
        )}

        {/* Power banks: their own fleet breakdown, by Capacity and Colour — not SD card's GB/Black-Green. */}
        {powerBankView && (
          <PowerBankSummary
            d={d}
            items={items}
            attentionHref="/dashboard?type=power_bank#attention"
            brokenCount={powerBankBrokenValue}
            retiredCount={powerBankRetiredValue}
          />
        )}

        {/* Mobile / power bank tiles: an even 3-column grid (3 + 3 on a laptop, 2 per row on a tablet, 1 on a phone). */}
        {(mobileView || powerBankView) && (
          <style>{`
.kpi-mob.kpi-mob{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.kpi-mob.kpi-mob > * span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media (max-width:820px){.kpi-mob.kpi-mob{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:480px){.kpi-mob.kpi-mob{grid-template-columns:1fr}}
`}</style>
        )}
        {/* SD card tiles: rows that always fill the full width (4 + 3 on a laptop), labels on one line. */}
        {!rigView && !mobileView && !powerBankView && (
          <style>{`
.kpi-sd.kpi-sd{display:flex;flex-wrap:wrap;gap:12px}
.kpi-sd.kpi-sd > *{flex:1 1 230px;min-width:0}
.kpi-sd.kpi-sd > * span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`}</style>
        )}
        <section
          className={
            rigView
              ? `${styles.kpiGrid} ${styles.kpiGridRig}`
              : mobileView || powerBankView
                ? `${styles.kpiGrid} kpi-mob`
                : `${styles.kpiGrid} kpi-sd`
          }
          aria-label="Overview"
        >
          <style>{`
.kpi-city{position:relative;margin-top:4px;font-size:.82rem}
.kpi-city > summary{cursor:pointer;color:var(--link-text);list-style:none;display:inline-block;padding:2px 0}
.kpi-city > summary::-webkit-details-marker{display:none}
.kpi-city[open] > summary{font-weight:600}
.kpi-city > div{position:absolute;left:0;top:100%;z-index:30;min-width:220px;max-height:300px;overflow:auto;background:var(--background);border:1px solid var(--soft-bg);border-radius:10px;box-shadow:0 10px 30px rgba(15,23,42,.15);padding:6px}
.kpi-city a{display:flex;justify-content:space-between;gap:16px;padding:6px 8px;border-radius:6px;color:var(--foreground);text-decoration:none;white-space:nowrap}
.kpi-city a:hover{background:var(--soft-bg)}
.kpi-city a span{color:var(--foreground)}
.kpi-tile{display:flex}
.kpi-tile > a{flex:1;min-width:0}
@media (max-width: 640px) {
  .kpi-city > div{position:fixed;left:12px;right:12px;bottom:12px;top:auto;min-width:0;max-width:none;max-height:min(60vh,420px);box-shadow:0 -10px 30px rgba(15,23,42,.25)}
  .kpi-city a{white-space:normal}
}
`}</style>
          {hidden > 0 && (
            <div className={styles.kpi} style={{ "--kpi": "var(--series-7)" } as CSSProperties}>
              <span className={styles.kpiIcon}><Icon name="layers" size={22} /></span>
              <span className={styles.kpiBody}>
                <span className={styles.kpiLabel}>Demo rigs</span>
                <span className={styles.kpiValue}>{n(hidden)}</span>
                <span className={styles.kpiHint}>Count only · included in total</span>
              </span>
            </div>
          )}
          {kpis.map((k) =>
            k.cities || k.routes || k.storage || k.hubs || k.teams || k.baselineKey || k.dupes ? (
              <div key={k.label} className={styles.kpi} style={{ "--kpi": k.color, overflow: "visible" } as CSSProperties}>
                <span className={styles.kpiIcon}>
                  <Icon name={k.icon} size={22} />
                </span>
                <span className={styles.kpiBody} style={{ overflow: "visible" }}>
                  <Link href={k.href} style={{ color: "inherit", textDecoration: "none", display: "contents" }}>
                    <span className={styles.kpiLabel}>{k.label}</span>
                    <span className={styles.kpiValue}>{n(k.value)}</span>
                    {k.hint && <span className={styles.kpiHint}>{k.hint}</span>}
                  </Link>
                  {k.defn && (
                    <span style={{ display: "block", fontSize: "0.76rem", color: "var(--muted-text)", fontStyle: "italic", marginTop: 2 }}>{k.defn}</span>
                  )}
                  {k.cities && k.cities.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>{k.citiesLabel ?? "City wise"} ({k.cities.length}) ▾</summary>
                      <div>
                        {k.cities.map((c) => (
                          <Link key={c.city} href={c.href}>
                            <span>{c.city}</span>
                            <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                              <b>{n(c.count)}</b>
                              <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{c.pct}%</span>
                            </span>
                          </Link>
                        ))}
                      </div>
                    </details>
                  )}
                  {k.routes && k.routes.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>{k.routesLabel ?? "Routes"} ({k.routes.length}) ▾</summary>
                      <div>
                        {k.routes.map((r) => (
                          <Link key={r.label} href={r.href} title={r.fullLabel}>
                            <span>{r.label}</span>
                            <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                              <b>{n(r.count)}</b>
                              <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{r.pct}%</span>
                            </span>
                          </Link>
                        ))}
                      </div>
                    </details>
                  )}
                  {k.storage && k.storage.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>Storage wise ({k.storage.length}) ▾</summary>
                      <div>
                        {k.storage.map((st) => (
                          <Link key={st.storage} href={st.href}>
                            <span>{st.storage}</span>
                            <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                              <b>{n(st.count)}</b>
                              <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{st.pct}%</span>
                            </span>
                          </Link>
                        ))}
                        <span
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 16,
                            padding: "6px 8px",
                            marginTop: 4,
                            borderTop: "1px solid var(--rule)",
                            fontWeight: 700,
                          }}
                        >
                          <span>Total</span>
                          <b>{n(k.value)}</b>
                        </span>
                      </div>
                    </details>
                  )}
                  {k.storageOverrideKey && user.role === "admin" && canEditBrokenBaseline && (
                    <form
                      action={setBrokenStorageOverride}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        marginTop: 10,
                        padding: "8px 10px",
                        maxWidth: 220,
                        border: "1px solid var(--rule)",
                        borderRadius: 10,
                        background: "linear-gradient(180deg,var(--soft-bg),var(--soft-bg))",
                      }}
                    >
                      <input type="hidden" name="back" value={`/dashboard?${new URLSearchParams(keepParams)}`} />
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: "0.68rem",
                          fontWeight: 700,
                          color: "var(--muted-text)",
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            background: k.storageOverrideValue ? "var(--link-text)" : "var(--edge)",
                            display: "inline-block",
                            flexShrink: 0,
                          }}
                        />
                        Broken starting count{k.storageOverrideValue ? " · active" : ""}
                      </span>
                      <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
                        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                          <span style={{ fontSize: "0.68rem", color: "var(--muted-text)" }}>256 GB</span>
                          <input
                            type="number"
                            name="gb256"
                            min={0}
                            placeholder="0"
                            defaultValue={k.storageOverrideValue?.gb256 ?? ""}
                            style={{ width: 72, fontSize: "0.82rem", padding: "5px 8px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--background)" }}
                          />
                        </label>
                        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                          <span style={{ fontSize: "0.68rem", color: "var(--muted-text)" }}>512 GB</span>
                          <input
                            type="number"
                            name="gb512"
                            min={0}
                            placeholder="0"
                            defaultValue={k.storageOverrideValue?.gb512 ?? ""}
                            style={{ width: 72, fontSize: "0.82rem", padding: "5px 8px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--background)" }}
                          />
                        </label>
                        <button
                          type="submit"
                          style={{
                            fontSize: "0.78rem",
                            fontWeight: 600,
                            padding: "6px 16px",
                            borderRadius: 6,
                            border: "1px solid var(--edge)",
                            background: "var(--btn-bg)",
                            color: "var(--btn-text)",
                            cursor: "pointer",
                          }}
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  )}
                  {k.baselineKey && user.role === "admin" && (
                    <form
                      action={setRetiredBaseline}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        marginTop: 10,
                        padding: "8px 10px",
                        maxWidth: 220,
                        border: "1px solid var(--rule)",
                        borderRadius: 10,
                        background: "linear-gradient(180deg,var(--soft-bg),var(--soft-bg))",
                      }}
                    >
                      <input type="hidden" name="back" value={`/dashboard?${new URLSearchParams(keepParams)}`} />
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: "0.68rem",
                          fontWeight: 700,
                          color: "var(--muted-text)",
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            background: k.baselineValue !== undefined ? "var(--link-text)" : "var(--edge)",
                            display: "inline-block",
                            flexShrink: 0,
                          }}
                        />
                        Retired starting count{k.baselineValue !== undefined ? " · active" : ""}
                      </span>
                      <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
                        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                          <span style={{ fontSize: "0.68rem", color: "var(--muted-text)" }}>Already retired</span>
                          <input
                            type="number"
                            name="count"
                            min={0}
                            placeholder="0"
                            defaultValue={k.baselineValue ?? ""}
                            style={{ width: 72, fontSize: "0.82rem", padding: "5px 8px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--background)" }}
                          />
                        </label>
                        <button
                          type="submit"
                          style={{
                            fontSize: "0.78rem",
                            fontWeight: 600,
                            padding: "6px 16px",
                            borderRadius: 6,
                            border: "1px solid var(--edge)",
                            background: "var(--btn-bg)",
                            color: "var(--btn-text)",
                            cursor: "pointer",
                          }}
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  )}
                  {k.dupes && k.dupes.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>Unique / Duplicate ({k.dupes.length}) ▾</summary>
                      <div>
                        {k.dupes.map((dd) => (
                          <Link key={dd.label} href={dd.href}>
                            <span>{dd.label}</span>
                            <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                              <b>{n(dd.count)}</b>
                              <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{dd.pct}%</span>
                            </span>
                          </Link>
                        ))}
                      </div>
                    </details>
                  )}
                  {k.hubs && k.hubs.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>Hub wise ({k.hubs.length}) ▾</summary>
                      <div>
                        {k.hubs.map((h) => (
                          <Link key={h.hub} href={h.href}>
                            <span>{h.hub}</span>
                            <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                              <b>{n(h.count)}</b>
                              <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{h.pct}%</span>
                            </span>
                          </Link>
                        ))}
                      </div>
                    </details>
                  )}
                  {k.teams && k.teams.length > 0 && (
                    <details className="kpi-city" name="kpi-dropdown">
                      <summary>Rig team ▾</summary>
                      <div>
                        {k.teams.map((t) => (
                          <div key={t.label}>
                            <Link href={t.href} style={{ fontWeight: 600 }}>
                              <span>{t.label}</span>
                              <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                                <b>{n(t.count)}</b>
                                <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.8rem" }}>{t.pct}%</span>
                              </span>
                            </Link>
                            {t.cardColor.map((cc) => (
                              <Link key={cc.color} href={cc.href} style={{ paddingLeft: 24, color: "var(--muted-text)" }}>
                                <span>{cc.color}</span>
                                <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                                  <b style={{ fontWeight: 500 }}>{n(cc.count)}</b>
                                  <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.78rem" }}>{cc.pct}%</span>
                                </span>
                              </Link>
                            ))}
                            {t.cardStorage.map((cs, idx) => (
                              <Link
                                key={cs.storage}
                                href={cs.href}
                                style={{ paddingLeft: 24, color: "var(--muted-text)", ...(idx === 0 && { borderTop: "1px solid var(--rule)", marginTop: 4, paddingTop: 6 }) }}
                              >
                                <span>{cs.storage === "Unknown" ? "Size not set" : cs.storage}</span>
                                <span style={{ display: "inline-flex", gap: 10, alignItems: "baseline" }}>
                                  <b style={{ fontWeight: 500 }}>{n(cs.count)}</b>
                                  <span style={{ minWidth: 38, textAlign: "right", color: "var(--muted-text)", fontSize: "0.78rem" }}>{cs.pct}%</span>
                                </span>
                              </Link>
                            ))}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </span>
              </div>
            ) : (
            <Link key={k.label} href={k.href} className={styles.kpi} style={{ "--kpi": k.color } as CSSProperties}>
              <span className={styles.kpiIcon}>
                <Icon name={k.icon} size={22} />
              </span>
              <span className={styles.kpiBody}>
                <span className={styles.kpiLabel}>{k.label}</span>
                <span className={styles.kpiValue}>{n(k.value)}</span>
                {k.hint && <span className={styles.kpiHint}>{k.hint}</span>}
              </span>
            </Link>
            ),
          )}
        </section>

        <MonthlyReportCard
          report={monthly}
          keep={reportKeep}
          people={people
            .filter((p) => p.active !== "false")
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((p) => ({ id: p.person_id, label: `${p.name} (${ROLE_LABELS[p.role] ?? p.role})` }))}
          cities={[...new Set(hubs.map((h) => (h.city || h.name || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))}
          types={[...allowedTypes(user.role)]}
        />

        {rigView && showQc && (
          <section className={styles.card} id="unknown" aria-label="Rig audit" style={{ minWidth: 0, scrollMarginTop: 16 }}>
            <div className={styles.sectionHead}>
              <h2>Rig Audit ({unknownRows.length})</h2>
              <Link href="/rigs/unknown" className={styles.link}>
                Open Rig Audit
              </Link>
            </div>
            <p className={styles.muted}>
              Rigs with no handover, QC result or hardware update for more than {NO_ACTIVITY_DAYS} days (not with
              hardware, dead, R&amp;D, lost or damaged). City = city of the hub the rig is at. Click a rig for its reports.
            </p>
            {unknownRows.length === 0 ? (
              <p className={styles.ok}>No rigs need an audit right now.</p>
            ) : (
              <>
                <nav aria-label="Rig audit by city" style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "4px 0 12px" }}>
                  {[["", unknownRows.length] as [string, number], ...unknownCities].map(([city, count]) => {
                    const on = city === unknownCity;
                    return (
                      <Link
                        key={city || "all"}
                        href={unknownHref(city)}
                        aria-current={on ? "true" : undefined}
                        style={{
                          padding: "6px 14px",
                          borderRadius: 999,
                          border: "1px solid var(--edge)",
                          background: on ? "var(--btn-bg)" : "var(--background)",
                          color: on ? "var(--btn-text)" : "var(--secondary)",
                          textDecoration: "none",
                          fontWeight: on ? 700 : 500,
                          fontSize: "0.9rem",
                        }}
                      >
                        {city || "All cities"} · {count}
                      </Link>
                    );
                  })}
                </nav>
                <Pager path="/dashboard" params={sp} param="upage" anchor="unknown" page={unknownPage.page} pages={unknownPage.pages} start={unknownPage.start} shown={unknownPage.rows.length} total={unknownPage.total} />
                <div
                  className={styles.tableScroll}
                  role="region"
                  aria-label="Rig audit — scrollable table"
                  tabIndex={0}
                  style={{ maxHeight: "460px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
                >
                  <table className={styles.table} style={{ width: "100%", minWidth: "860px", borderCollapse: "separate", borderSpacing: 0 }}>
                    <thead>
                      <tr>
                        {["Rig", "City", "Hub", "Last with", "Status", "Last activity", "No activity for", "Reports"].map((h) => (
                          <th key={h} scope="col" style={TH_STYLE}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {unknownPage.rows.map((r) => (
                        <tr key={r.item_id}>
                          <td>
                            <Link href={`/rigs/unknown?${new URLSearchParams({ rig: r.item_id })}#report`} className={styles.link}>
                              {r.item_id}
                            </Link>
                          </td>
                          <td>{r.city}</td>
                          <td>{r.hub}</td>
                          <td>{r.who || "—"}</td>
                          <td>{STATUS_LABELS[r.status as Status] ?? r.status}</td>
                          <td>{istDay(Date.parse(r.lastActivity))}</td>
                          <td>{r.days} days</td>
                          <td style={{ whiteSpace: "normal" }}>
                            {r.latest ? `${r.reports} · ${r.latest.location}` : <span className={styles.muted}>None yet</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot style={{ position: "static" }}>
                      <tr>
                        <th scope="row" colSpan={7} style={{ ...TFOOT_STYLE, textAlign: "left" }}>
                          {unknownCity ? `Rigs to audit in ${unknownCity}` : "All rigs to audit"}
                        </th>
                        <td style={TFOOT_STYLE}>{n(unknownShown.length)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {showQc && (
          <RigMetrics
            items={items}
            rigFacts={rigFacts!}
            people={people}
            users={users}
            hubs={hubs}
            qcChecks={qcChecks}
            hardwareUpdates={hardwareUpdates}
            now={now}
            qcFrom={qcFrom}
            qcTo={qcTo}
            qcKeep={qcKeep}
            sanKeep={sanKeep}
            params={sp}
          />
        )}

        {showAck && (
          <section className={styles.card} id="acknowledgements" aria-label="Acknowledgements section">
            <AckChart
              by={ackBy}
              buckets={ackBuckets}
              href={ackHref}
              ackFrom={ackFrom}
              ackTo={ackTo}
              hidden={ackHidden}
              clearHref={ackClearHref}
              role={ackRole}
              roleHref={ackRoleHref}
              cities={ackCities}
              city={ackCity}
              avgResponse={avgResponse}
            />
          </section>
        )}

        <section className={styles.card} aria-label="Hub hierarchy">
          <div className={styles.sectionHead}>
            <h2>Hub hierarchy</h2>
            <span className={styles.muted}>Click a hub for everything about it</span>
          </div>
          <p className={styles.muted}>
            The main hub is at the top with the hubs under it. Each box shows the items the hub holds, including the
            hubs under it.
          </p>
          <HubOrgChart roots={tree} showEmpty={showEmpty} />
          {hiddenEmpty > 0 && !showEmpty && (
            <p className={styles.muted}>
              {hiddenEmpty} hub{hiddenEmpty === 1 ? "" : "s"} with no items {hiddenEmpty === 1 ? "is" : "are"} hidden.{" "}
              <Link href="/dashboard?empty=1" className={styles.link}>
                Show {hiddenEmpty === 1 ? "it" : "them"}
              </Link>
            </p>
          )}
          {showEmpty && (
            <p className={styles.muted}>
              <Link href="/dashboard" className={styles.link}>
                Hide hubs with no items
              </Link>
            </p>
          )}
        </section>

        <div className={styles.chartRow}>
          <section className={styles.card} aria-label="Items by status">
            <h2>Items by status</h2>
            {statusRows.length ? <BarList rows={statusRows} /> : <p className={styles.muted}>No items.</p>}
          </section>
          <section className={styles.card} aria-label="Items by hub">
            <h2>Items by hub</h2>
            {hubRows.length ? <BarList rows={hubRows} /> : <p className={styles.muted}>No items at any hub.</p>}
          </section>
        </div>

        {mobileView && <MobileCharts items={items} />}
        {powerBankView && <PowerBankCharts items={items} />}
        {powerBankView &&
          (() => {
            // Pick any power bank and see its full history (every handover, correction and status
            // change) without leaving the Dashboard — same event data /inventory/<id>'s own History
            // table reads, just filtered to one item and shown inline here instead.
            const pbItems = items.filter((i) => i.item_type === "power_bank");
            const pbHubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
            const pbPersonName = new Map(people.map((p) => [p.person_id, p.name]));
            const selectedId = one(sp.pb);
            const selected = selectedId ? pbItems.find((i) => i.item_id === selectedId) : undefined;
            const pbHistory = selected
              ? pbEvents
              : [];
            return (
              <section className={styles.card} aria-label="Power bank history" id="pb-history">
                <h2>Power bank history</h2>
                <p className={styles.muted}>Pick a power bank to see its full history right here.</p>
                <FilterForm style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "8px 0" }}>
                  <input type="hidden" name="type" value="power_bank" />
                  <select
                    name="pb"
                    defaultValue={selectedId}
                    style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid var(--edge)", minWidth: 220 }}
                  >
                    <option value="">Choose a power bank…</option>
                    {pbItems
                      .slice()
                      .sort((a, b) => a.item_id.localeCompare(b.item_id))
                      .map((i) => (
                        <option key={i.item_id} value={i.item_id}>
                          {i.item_id}
                          {i.brand ? ` — ${i.brand}` : ""}
                          {i.model ? ` ${i.model}` : ""}
                        </option>
                      ))}
                  </select>
                  <button type="submit">Show history</button>
                  {selectedId && (
                    <Link href="/dashboard?type=power_bank#pb-history" className={styles.link}>
                      Clear
                    </Link>
                  )}
                </FilterForm>

                {selectedId && !selected && <p className={styles.error}>That power bank wasn&apos;t found.</p>}

                {selected && (
                  <>
                    <p style={{ margin: "4px 0 10px" }}>
                      <strong>{selected.item_id}</strong> — {STATUS_LABELS[selected.status] ?? selected.status} ·{" "}
                      {pbHubName.get(selected.current_hub) ?? selected.current_hub} · held by{" "}
                      {pbPersonName.get(selected.current_holder) ?? (selected.current_holder || "—")} ·{" "}
                      <Link
                        href={`/inventory/${encodeURIComponent(selected.item_id)}?type=power_bank`}
                        className={styles.link}
                      >
                        Open full item page
                      </Link>
                    </p>
                    {pbHistory.length === 0 ? (
                      <p className={styles.muted}>No events yet for this power bank.</p>
                    ) : (
                      <div
                        className={styles.tableScroll}
                        role="region"
                        aria-label="Power bank history — scrollable table"
                        tabIndex={0}
                        style={{ maxHeight: 420, maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
                      >
                        <table className={styles.table} style={{ width: "100%", minWidth: 760, borderCollapse: "separate", borderSpacing: 0 }}>
                          <thead>
                            <tr>
                              {["When", "Action", "From → To", "Hub", "Status", "By", "Note"].map((h) => (
                                <th key={h} scope="col" style={TH_STYLE}>
                                  {h}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {pbHistory.map((e) => (
                              <tr key={e.event_id}>
                                <td style={{ whiteSpace: "nowrap" }}>{formatIst(e.occurred_at)} IST</td>
                                <td>{e.action}</td>
                                <td>
                                  {pbPersonName.get(e.from_person) ?? (e.from_person || "—")} →{" "}
                                  {pbPersonName.get(e.to_person) ?? (e.to_person || "—")}
                                </td>
                                <td>{pbHubName.get(e.hub) ?? e.hub}</td>
                                <td>{STATUS_LABELS[e.status_after] ?? e.status_after}</td>
                                <td>{e.recorded_by}</td>
                                <td style={{ whiteSpace: "normal" }}>{e.note}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </section>
            );
          })()}

        <DailyMoves
          title={`${typesTitle(moveTypes)} moved per day`}
          unit={typesTitle(moveTypes).toLowerCase()}
          days={movedDays}
          types={typeOptions}
          itemTypes={moveTypes}
          people={moveOptions.people}
          cities={moveOptions.cities}
          roles={moveOptions.roles}
          person={movePerson}
          city={moveCity}
          role={moveRole}
          from={moveRange.from}
          to={moveRange.to}
          today={istDate(now)}
          datesChosen={!!(one(sp.mfrom) || one(sp.mto))}
          cut={moveRange.cut}
          keep={moveKeep}
        />

        <HourlyMoves
          hours={movedHours}
          itemType={hourTypes}
          types={typeOptions}
          people={hourOptions.people}
          cities={hourOptions.cities}
          roles={hourOptions.roles}
          person={hourPerson}
          city={hourCity}
          role={hourRole}
          from={hourRange.from}
          to={hourRange.to}
          today={istDate(now)}
          days={hourRange.days}
          filtered={!!(hourTypes.length || hourPerson.length || hourCity.length || hourRole.length || one(sp.hfrom) || one(sp.hto))}
          keep={hourKeep}
        />

        <FieldUsageCard
          unit={rigView ? "rigs" : mobileView ? "mobiles" : powerBankView ? "power banks" : "SD cards"}
          usage={usage}
          from={usageRange.from}
          to={usageRange.to}
          today={istDate(now)}
          city={usageCity}
          person={usagePerson}
          model={usageModel}
          includeOut={usageOut}
          cities={usageOptions.cities}
          fos={usageOptions.fos}
          models={usageOptions.models}
          names={new Map(people.map((p) => [p.person_id, p.name]))}
          hubNames={new Map(hubs.map((h) => [h.hub_id, h.name]))}
          keep={usageKeep}
          now={now}
          allPageRaw={sp.fupage}
          allPageSize={USAGE_PAGE_SIZE}
          params={sp}
        />

        <div style={{ display: "grid", gap: 20 }}>
          {/* NEEDS ATTENTION — table (full width, so every column shows) */}
          <section className={styles.card} id="attention" aria-label="Needs attention" style={{ minWidth: 0 }}>
            <h2>Needs attention</h2>
            <p className={styles.muted}>
              Only delayed cards: each item an FO, IFO, rig team or internal person has held, or that was sent to a hub
              and not received, for more than {LATE_AFTER_HOURS} hours since its last send or receive. Cards with the same
              person, sender and send date are one row; Count = how many. Oldest first. Click a name or the Count to see
              only those delayed items.
            </p>

            {delayed.length > 0 && (
              <AttentionFilter cities={cityOptions} roles={roleOptions} city={cityFilter} role={roleFilter} keep={keepParams} />
            )}

            {delayed.length > 0 && shownDelayed.length === 0 ? (
              <p className={styles.muted}>Nothing matches this filter.</p>
            ) : delayed.length === 0 ? (
              <p className={styles.ok}>
                <span className={`${styles.icon} ${styles.iconGood}`} aria-hidden>
                  ✓
                </span>{" "}
                No delayed {rigView ? "rigs" : mobileView ? "mobiles" : powerBankView ? "power banks" : "cards"} right now.
              </p>
            ) : (
              <>
              <Pager path="/dashboard" params={sp} param="apage" anchor="attention" page={delayedPage.page} pages={delayedPage.pages} start={delayedPage.start} shown={delayedPage.rows.length} total={delayedPage.total} />
              <div
                className={styles.tableScroll}
                role="region"
                aria-label="Delayed cards — scrollable table"
                tabIndex={0}
                style={{ maxHeight: "560px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
              >
                <table className={styles.table} style={{ width: "100%", minWidth: "900px", borderCollapse: "separate", borderSpacing: 0 }}>
                  <thead>
                    <tr>
                      {["Type", "Person", "Role", "City", "Sent by", "Sent on", "Count", "Out for", "Note", "Issue", "Action"].map((h) => (
                        <th key={h} scope="col" style={TH_STYLE}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {delayedPage.rows.map((r) => {
                      // This row can be several items (same type/person/role/city/sender/send-date)
                      // grouped into one Count. Each item has its OWN note (saved per item_id below in
                      // the drill-down table), so collect every one of them here instead of picking just
                      // one — a single inline box can't honestly represent several different notes.
                      const itemNotes = r.items
                        .map((it) => latestNoteByItem.get(it.id))
                        .filter((note): note is NonNullable<typeof note> => !!note && !!note.note.trim());
                      const distinctNotes = new Set(itemNotes.map((note) => note.note.trim()));
                      // Action column: taken as soon as ANY item in the row has a note — not pending just
                      // because they don't all match yet.
                      const actionTaken = itemNotes.length > 0;
                      // Single-item rows (the common case) still get the quick inline editor, attached to
                      // that one item. Multi-item rows where every noted item agrees (or only one of them
                      // has a note so far) also get it, editing/adding against that one item. Only once
                      // the items actually disagree does the inline box stop making sense — those rows
                      // point at the drill-down below instead, where each item's note is its own.
                      const existing = itemNotes[0];
                      const forItem = r.items.length === 1 ? r.items[0]?.id : (existing?.item_id ?? r.items[0]?.id);
                      const showInline = distinctNotes.size <= 1;
                      return (
                      <tr key={r.key} style={r.key === detailKey ? { background: "var(--selected-bg)" } : undefined}>
                        <td>{r.type}</td>
                        <td style={{ whiteSpace: "normal" }}>
                          <Link href={detailHref(r.key)} title="Show only these delayed items">
                            {r.person}
                          </Link>
                        </td>
                        <td>{r.role}</td>
                        <td>{r.city}</td>
                        <td style={{ whiteSpace: "normal" }}>{r.sentBy}</td>
                        <td>{r.sentOn}</td>
                        <td className={styles.num}>
                          <Link href={detailHref(r.key)} className={styles.link} title="Show only these delayed items">
                            {n(r.count)}
                          </Link>
                        </td>
                        <td>{howLong(r.hours)}</td>
                        <td style={{ minWidth: 180 }}>
                          {!forItem ? (
                            <span className={styles.muted}>—</span>
                          ) : !showInline ? (
                            // These items don't all have the same note (or some have none) — showing just
                            // one here would hide that, so link to the drill-down instead, where each
                            // item's own note is shown and edited separately.
                            <Link href={detailHref(r.key)} className={styles.link} style={{ fontSize: "0.78rem" }}>
                              {itemNotes.length} of {r.items.length} noted — view individually
                            </Link>
                          ) : (
                            <form action={addDelayNote} style={{ display: "flex", gap: 4 }} data-progress="1">
                              <input type="hidden" name="item_id" value={forItem} />
                              <input type="hidden" name="item_type" value={r.type} />
                              <input type="hidden" name="person" value={r.person} />
                              <input type="hidden" name="sent_by" value={r.sentBy} />
                              <input
                                name="note"
                                defaultValue={existing?.note ?? ""}
                                placeholder="Add a note…"
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  padding: "3px 6px",
                                  border: "1px solid var(--border)",
                                  borderRadius: 6,
                                  background: "var(--surface-1)",
                                  color: "var(--text-primary)",
                                  fontSize: "0.8rem",
                                }}
                              />
                              <button type="submit" style={{ padding: "3px 8px", fontSize: "0.78rem" }}>
                                Save
                              </button>
                            </form>
                          )}
                        </td>
                        <td>
                          <span className={`${styles.icon} ${TONE.warning}`} aria-hidden>
                            {GLYPH.warning}
                          </span>{" "}
                          {r.issue}
                        </td>
                        <td>
                          {actionTaken ? (
                            <span style={{ color: "var(--ok-text)", fontWeight: 600 }}>Action taken</span>
                          ) : (
                            <span style={{ color: "var(--error-text)", fontWeight: 600 }}>Action pending</span>
                          )}
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                  <tfoot style={{ position: "static" }}>
                    <tr>
                      <th scope="row" colSpan={6} style={{ ...TFOOT_STYLE, textAlign: "left" }}>
                        Total delayed cards
                      </th>
                      <td className={styles.num} style={TFOOT_STYLE}>
                        {n(shownDelayed.reduce((t, r) => t + r.count, 0))}
                      </td>
                      <td colSpan={4} style={TFOOT_STYLE}>
                        {n(shownDelayed.length)} row{shownDelayed.length === 1 ? "" : "s"}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              </>
            )}

            {detailRow && (
              <div id="delayed-items" style={{ marginTop: 20, scrollMarginTop: 80 }}>
                <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                  <h3 style={{ margin: 0 }}>
                    Delayed items — {detailRow.person} ({detailRow.role}) · sent by {detailRow.sentBy} on {detailRow.sentOn} ·{" "}
                    {n(detailRow.items.length)}
                  </h3>
                  <Link href={closeDetailHref} className={styles.link}>
                    Close
                  </Link>
                </div>
                <p className={styles.muted} style={{ margin: "4px 0 10px" }}>
                  Only these items: out for more than {LATE_AFTER_HOURS} hours since their last send or receive. Oldest first.
                </p>
                <div
                  className={styles.tableScroll}
                  role="region"
                  aria-label="Delayed items — scrollable table"
                  tabIndex={0}
                  style={{ maxHeight: "420px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
                >
                  <table className={styles.table} style={{ width: "100%", minWidth: "980px", borderCollapse: "separate", borderSpacing: 0 }}>
                    <thead>
                      <tr>
                        {["Item ID", "Type", "City", "Sent by", "Sent at", "Out for", "Status", "Note"].map((h) => (
                          <th key={h} scope="col" style={TH_STYLE}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {detailRow.items.map((it) => (
                        <tr key={it.id}>
                          <td>
                            <Link
                              href={`/inventory/${encodeURIComponent(it.id)}${it.type ? `?type=${encodeURIComponent(it.type)}` : ""}`}
                              className={styles.link}
                            >
                              {it.id}
                            </Link>
                          </td>
                          <td>{it.type}</td>
                          <td>{it.city}</td>
                          <td>{it.sentBy}</td>
                          <td>{it.sentAt}</td>
                          <td>{howLong(it.hours)}</td>
                          <td>{it.status}</td>
                          <td style={{ minWidth: 220 }}>
                            {(() => {
                              const existingNote = latestNoteByItem.get(it.id);
                              return (
                                <div style={{ display: "flex", gap: 6 }}>
                                  <form action={addDelayNote} style={{ display: "flex", gap: 6, flex: 1, minWidth: 0 }} data-progress="1">
                                    <input type="hidden" name="item_id" value={it.id} />
                                    <input type="hidden" name="item_type" value={it.type} />
                                    <input type="hidden" name="person" value={detailRow.person} />
                                    <input type="hidden" name="sent_by" value={it.sentBy} />
                                    <input
                                      name="note"
                                      required
                                      // Was always blank here before, even right after saving — the saved
                                      // note never got read back into the box, so it LOOKED like nothing
                                      // had been saved. Now it's prefilled with whatever's actually saved.
                                      defaultValue={existingNote?.note ?? ""}
                                      placeholder="Add a note…"
                                      style={{
                                        flex: 1,
                                        minWidth: 0,
                                        padding: "4px 8px",
                                        border: "1px solid var(--border)",
                                        borderRadius: 6,
                                        background: "var(--surface-1)",
                                        color: "var(--text-primary)",
                                        fontSize: "0.85rem",
                                      }}
                                    />
                                    <button type="submit" style={{ padding: "4px 10px", fontSize: "0.85rem" }}>
                                      Save
                                    </button>
                                  </form>
                                  {existingNote && (
                                    <form action={deleteDelayNote} data-progress="1">
                                      <input type="hidden" name="note_id" value={existingNote.note_id} />
                                      <button
                                        type="submit"
                                        title="Delete this note"
                                        style={{
                                          padding: "4px 10px",
                                          fontSize: "0.85rem",
                                          color: "var(--error-text)",
                                          border: "1px solid var(--border)",
                                          borderRadius: 6,
                                          background: "var(--surface-1)",
                                        }}
                                      >
                                        Delete
                                      </button>
                                    </form>
                                  )}
                                </div>
                              );
                            })()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* DELAY NOTES LOG — every note saved above (against an individual delayed item), in its own
                table: Date, Item type, Item ID, Person, With whom, Note. Newest first. */}
            {delayNoteLog.length > 0 && (
              <div id="delay-notes" style={{ marginTop: 24, paddingTop: 20, borderTop: "1px solid var(--border)", scrollMarginTop: 80 }}>
                <h3 style={{ margin: "0 0 10px" }}>Delay notes ({delayNoteLog.length})</h3>
                <Pager path="/dashboard" params={sp} param="dnpage" anchor="delay-notes" page={notesPage.page} pages={notesPage.pages} start={notesPage.start} shown={notesPage.rows.length} total={notesPage.total} />
                <div
                  className={styles.tableScroll}
                  role="region"
                  aria-label="Delay notes — scrollable table"
                  tabIndex={0}
                  style={{ maxHeight: "360px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
                >
                  <table className={styles.table} style={{ width: "100%", minWidth: "760px", borderCollapse: "separate", borderSpacing: 0 }}>
                    <thead>
                      <tr>
                        {["Date", "Item", "Item ID", "Person", "With whom", "Note", ""].map((h) => (
                          <th key={h} scope="col" style={TH_STYLE}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {notesPage.rows.map((note) => (
                        <tr key={note.note_id}>
                          <td>{note.recorded_at ? formatIst(note.recorded_at) : "—"}</td>
                          <td>{note.item_type || "—"}</td>
                          <td>
                            <Link
                              href={`/inventory/${encodeURIComponent(note.item_id)}${
                                note.item_type ? `?type=${encodeURIComponent(note.item_type)}` : ""
                              }`}
                              className={styles.link}
                            >
                              {note.item_id}
                            </Link>
                          </td>
                          <td>{note.person || "—"}</td>
                          <td>{note.sent_by || "—"}</td>
                          <td style={{ whiteSpace: "normal" }}>{note.note}</td>
                          <td>
                            <form action={deleteDelayNote} data-progress="1">
                              <input type="hidden" name="note_id" value={note.note_id} />
                              <button
                                type="submit"
                                title="Delete this note"
                                style={{
                                  padding: "3px 8px",
                                  fontSize: "0.78rem",
                                  color: "var(--error-text)",
                                  border: "1px solid var(--border)",
                                  borderRadius: 6,
                                  background: "var(--surface-1)",
                                }}
                              >
                                Delete
                              </button>
                            </form>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* WHO HAS ITEMS */}
          <section className={styles.card} aria-label="Who has items" style={{ minWidth: 0 }}>
            <h2>Who has items</h2>

            <div
              className={styles.tableScroll}
              role="region"
              aria-label="Who has items — scrollable table"
              tabIndex={0}
              style={{ maxHeight: "560px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
            >
              <table
                className={styles.table}
                style={{ width: "100%", minWidth: "420px", borderCollapse: "separate", borderSpacing: 0 }}
              >
                <thead>
                  <tr>
                    <th scope="col" style={TH_STYLE}>
                      Person
                    </th>
                    <th scope="col" className={styles.num} style={TH_STYLE}>
                      Items
                    </th>
                    <th scope="col" className={styles.num} style={TH_STYLE}>
                      Longest
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {d.holders.length === 0 ? (
                    <tr>
                      <td colSpan={3} className={styles.muted}>
                        Nothing is out right now.
                      </td>
                    </tr>
                  ) : (
                    holdersSorted.map((h) => (
                      <tr key={h.person_id}>
                        <td style={{ whiteSpace: "normal", overflow: "visible", overflowWrap: "anywhere" }}>
                          <Link
                            href={inventory({ holder: h.person_id })}
                            style={{
                              display: "block",
                              whiteSpace: "normal",
                              overflow: "visible",
                              textOverflow: "clip",
                              overflowWrap: "anywhere",
                              maxWidth: "none",
                            }}
                          >
                            {h.name}
                          </Link>

                          {h.role && (
                            <span className={styles.muted} style={{ display: "block", marginTop: 4 }}>
                              {ROLE_LABELS[h.role]}
                            </span>
                          )}
                        </td>

                        <td className={styles.num}>{n(h.count)}</td>

                        <td className={styles.num}>{days(h.oldestDays)}</td>
                      </tr>
                    ))
                  )}
                </tbody>

                <tfoot style={{ position: "static" }}>
                  <tr>
                    <th scope="row" style={{ ...TFOOT_STYLE, textAlign: "left" }}>
                      Grand total
                    </th>
                    <td className={styles.num} style={TFOOT_STYLE}>
                      {n(holdersTotal)}
                    </td>
                    <td className={styles.num} style={TFOOT_STYLE}>
                      —
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>
        </div>

        <p className={styles.muted}>
          <Link href="/dashboard/analytics" className={styles.link}>
            More analytics
          </Link>{" "}
          — hub owned vs held, longest out, data health.
        </p>
      </main>
    </div>
  );
}