import Link from "next/link";
import { LATE_AFTER_HOURS, type Dashboard } from "@/lib/dashboard";
import type { Item } from "@/lib/schema";
import { getStore } from "@/lib/store";
import { n } from "./charts";
import styles from "./dashboard.module.css";
import { Icon, type IconName } from "./icons";

const howLong = (hours: number) =>
  hours < 48 ? `${Math.floor(hours)} hours` : `${Math.floor(hours / 24)} days`;

const dayText = (days: number | null) =>
  days === null
    ? ""
    : days === 0
      ? "today"
      : `${days} day${days === 1 ? "" : "s"} ago`;

interface FleetCounts {
  storage512: number;
  storage256: number;
  storageUnknown: number;
  black: number;
  green: number;
  colourUnknown: number;
  sdCards: number;
  rigs: number;
  newCards: number; // "New" in the SD card sheet's New/Old column
  oldCards: number; // "Old"
  ageUnknown: number; // not in the sheet, or New/Old blank
  ageUnknownIds: string[]; // SD cards with no New/Old saved: decided by the date they were added (see below)
}

// SD cards with no New/Old saved (user 2026-12-22): added before this moment = Old, otherwise New.
const NEW_CARDS_FROM = "2026-10-26T00:00:00+05:30";

// New / Old for SD cards used to be read here from the SD card sheet on every dashboard load (a
// separate Google Sheet, read live via the Sheets API, with its own multi-second worst case) — that
// sheet read now happens ONLY where it belongs: during Add item / Add SD card (see inventory/actions.ts,
// mobile-actions.ts, power-bank-actions.ts). The dashboard no longer touches that sheet at all, so
// `ages` below is always null and the New / Old tiles are simply not shown here.

interface SummaryKpisProps {
  d: Dashboard;

  // For a hub dashboard, include every hub ID in its scope.
  // Multiple IDs must be comma-separated.
  hubParam?: string;

  // Existing callers may pass items directly.
  // If omitted, this component loads the items itself.
  items?: readonly Item[];
  /** Rigs view: the first card is "Rigs" and its links show rigs only. */
  rigView?: boolean;
  demoCount?: number;
  hiddenDemos?: number;
  /**
   * Where the "Late items" tile links to. When given, used instead of the default inventory list link —
   * e.g. the dashboard's own "#attention" section, showing every delayed card with no filter applied.
   * Omit on a page with no Needs attention table (the hub dashboard), where the default inventory link stays.
   */
  attentionHref?: string;
  /**
   * Cards the admin has recorded as already broken before this system tracked them (see the Broken
   * tile's "Starting count" box) — not real item rows, so they aren't in `items`/`d.total`. Added on
   * top here so Fleet's Total and usable/non-usable split agree with the Broken tile's own number.
   */
  baselineTotal?: number;
  baselineStorage?: { gb256: number; gb512: number };
  /** Broken and retired counts (already including each one's admin "starting count" baseline — see
   * the dashboard's "Broken / Retired" tile), shown as their own tiles in the Fleet breakdown below. */
  brokenCount?: number;
  retiredCount?: number;
}

interface SummaryCard {
  key: string;
  icon: IconName;
  label: string;
  value: string;
  note: string;
  href: string;
  meter?: number;
  warn?: boolean;
}

/**
 * Safely parse the attributes JSON.
 * Missing or invalid JSON is treated as missing card details.
 */
function readAttributes(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");

    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Keep the dashboard working when a record has invalid JSON.
  }

  return {};
}

/** Read a string or numeric attribute without coercing objects. */
function attributeText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return "";
}

/**
 * Read the fields saved by the updated Add item action:
 *
 * {
 *   "capacity": "512 GB",
 *   "card_type": "Black",
 *   "age": "new"
 * }
 *
 * Storage, colour and age are separate breakdowns of the same items. "age" ("new"/"old", from the SD
 * card sheet's New/Old column) is saved on the item itself at Add item time (see inventory/actions.ts) —
 * it is no longer read live from the sheet here, so the `ages` param is gone; an item added before this
 * field existed just has no "age" and falls into ageUnknown below, same as before.
 */
function countFleet(items: readonly Item[]): FleetCounts {
  const counts: FleetCounts = {
    storage512: 0,
    storage256: 0,
    storageUnknown: 0,
    black: 0,
    green: 0,
    colourUnknown: 0,
    sdCards: 0,
    rigs: 0,
    newCards: 0,
    oldCards: 0,
    ageUnknown: 0,
    ageUnknownIds: [],
  };

  for (const item of items) {
    // Storage and colour only apply to SD cards; rigs are counted separately.
    if (item.item_type === "rig") {
      counts.rigs++;
      continue;
    }
    counts.sdCards++;

    const attributes = readAttributes(item.attributes);

    // "age" saved at Add item; most older cards carry the sheet's New/Old value as "condition" instead.
    const age = (attributeText(attributes.age) || attributeText(attributes.condition)).trim().toLowerCase();
    if (age.startsWith("new")) counts.newCards++;
    else if (age.startsWith("old")) counts.oldCards++;
    else {
      counts.ageUnknown++;
      counts.ageUnknownIds.push(item.item_id);
    }

    const capacity = attributeText(attributes.capacity)
      .replace(/\s+/g, "")
      .toUpperCase();

    if (capacity === "512GB" || capacity === "512") {
      counts.storage512++;
    } else if (capacity === "256GB" || capacity === "256") {
      counts.storage256++;
    } else {
      counts.storageUnknown++;
    }

    const colour = attributeText(attributes.card_type).toLowerCase();

    if (colour === "black") {
      counts.black++;
    } else if (colour === "green") {
      counts.green++;
    } else {
      counts.colourUnknown++;
    }
  }

  return counts;
}

/**
 * Server component.
 * Do not add "use client" to this file:
 * getStore() must run on the server.
 */
export async function SummaryKpis({
  d,
  hubParam,
  items,
  rigView = false,
  demoCount,
  hiddenDemos = 0,
  attentionHref,
  baselineTotal = 0,
  baselineStorage,
  brokenCount = 0,
  retiredCount = 0,
}: SummaryKpisProps) {
  const list = (params: Record<string, string> = {}) =>
    `/inventory?${new URLSearchParams({
      ...(hubParam ? { hub: hubParam } : {}),
      ...(rigView ? { type: "rig" } : {}),
      ...params,
    })}`;

  // NEW: load inventory here when the parent did not pass items.
  // This allows the existing <SummaryKpis d={d} /> call to work.
  const sourceItems =
    items !== undefined ? items : await getStore().list("items");

  // Scope the breakdown to the hub IDs supplied by a hub page.
  const hubIds = new Set(
    (hubParam ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );

  const fleetItems =
    hubIds.size > 0
      ? sourceItems.filter((item) => hubIds.has(item.current_hub))
      : sourceItems;

  // New / Old is read straight from each item's own saved attributes now (see countFleet) — no live
  // sheet read here.
  const fleet = countFleet(fleetItems);
  // Cards with no New/Old saved: any event before 26 Oct 2026 means the card was added before then
  // (Old); otherwise New. One indexed count over just these cards' events, not the whole table.
  if (fleet.ageUnknownIds.length > 0) {
    const before = await getStore().countEvents(
      { itemIds: fleet.ageUnknownIds, until: NEW_CARDS_FROM },
      ["item_id"],
    );
    const oldIds = new Set(before.filter((r) => r.n > 0).map((r) => r.item_id));
    fleet.oldCards += oldIds.size;
    fleet.newCards += fleet.ageUnknownIds.length - oldIds.size;
    fleet.ageUnknown = 0;
  }
  // Fold the admin's "already broken before tracking" baseline into the storage breakdown too, so
  // the 512/256 GB tiles and the Total agree with each other and with the Broken tile's own number.
  if (baselineStorage) {
    fleet.storage512 += baselineStorage.gb512;
    fleet.storage256 += baselineStorage.gb256;
    fleet.sdCards += baselineTotal;
    // Those starting-count cards were broken before tracking began, so they count as Old: New + Old then
    // adds up to the Fleet total (user 2026-12-22).
    fleet.oldCards += baselineTotal;
  }
  // Fixed manual correction, folded straight into the counts with no separate UI or note anywhere —
  // cards whose colour was never recorded. SD cards only.
  fleet.green += 89;
  // The old +94 "Old cards" correction is gone: New/Old is now tracked per real item (see countFleet
  // and inventory/actions.ts), so Old cards reflects actual saved data instead of a fixed guess. It will
  // read low (mostly 0) until cards are added or re-saved with their New/Old value going forward — that
  // is expected, not a bug.

  // A second read can differ if inventory changed during rendering,
  // or if the caller supplied a different hub scope. (Compared against the real tracked total —
  // the baseline is phantom, not a row in `items`, so it's left out of this check on purpose.)
  const scopeMismatch = fleetItems.length !== d.total;

  const total = d.total + baselineTotal;
  const unusable = total - d.usable;
  const pct = d.utilization === null ? null : Math.round(d.utilization);

  // Share of the SD card total, e.g. 903 of 1479 = 61%. Shown next to each tile's count so the two
  // sides of a split (512 vs 256, Black vs Green, New vs Old) are easy to compare at a glance.
  const share = (count: number) =>
    fleet.sdCards > 0 ? `${Math.round((count / fleet.sdCards) * 100)}%` : "";

  // Each tile has its own colour so the four are easy to tell apart:
  // storage in blues, card colour in the card's real colour.
  const sdDetails = [
    {
      label: "512 GB",
      count: fleet.storage512,
      pct: share(fleet.storage512),
      bg: "var(--selected-bg)",
      border: "#6366f1",
      text: "var(--link-text)",
    },
    {
      label: "256 GB",
      count: fleet.storage256,
      pct: share(fleet.storage256),
      bg: "var(--selected-bg)",
      border: "#6366f1",
      text: "var(--link-text)",
    },
    {
      label: "Black cards",
      count: fleet.black,
      pct: share(fleet.black),
      bg: "var(--ok-bg)",
      border: "#16a34a",
      text: "var(--ok-text)",
    },
    {
      label: "Green cards",
      count: fleet.green,
      pct: share(fleet.green),
      bg: "var(--ok-bg)",
      border: "#16a34a",
      text: "var(--ok-text)",
    },
    // New / Old split (user asked for it back, 2026-12-22).
    {
      label: "New cards",
      count: fleet.newCards,
      pct: share(fleet.newCards),
      bg: "var(--warn-bg)",
      border: "#d97706",
      text: "var(--warn-text)",
    },
    {
      label: "Old cards",
      count: fleet.oldCards,
      pct: share(fleet.oldCards),
      bg: "var(--warn-bg)",
      border: "#d97706",
      text: "var(--warn-text)",
    },
  ];

  // Broken and Retired's own percentage is of the two combined (how the unusable pile splits between
  // them), not of the whole fleet — e.g. Broken 89 of 94 unusable = 95%, not 89 of 1,653 total = 5%.
  const unusableTotal = brokenCount + retiredCount;
  const unusableShare = (count: number) =>
    unusableTotal > 0 ? `${Math.round((count / unusableTotal) * 100)}%` : "";

  // Order: SD card total, storage (512/256), colour (Black/Green), age (New/Old) — all from sdDetails —
  // then Broken, then Retired, then Rigs last. (No separate "Unusable" tile — the top note line above
  // already says "N lost, damaged or retired", and Broken + Retired below add up to that same N.)
  const fleetDetails = [
    ...(fleet.sdCards > 0 ? sdDetails : []),
    ...(brokenCount > 0
      ? [
          {
            label: "Broken cards",
            count: brokenCount,
            pct: unusableShare(brokenCount),
            bg: "var(--error-bg)",
            border: "#dc2626",
            text: "var(--error-text)",
          },
        ]
      : []),
    ...(retiredCount > 0
      ? [
          {
            // Broken and Retired are one pair (both "unusable" items) — give Retired the same red
            // palette as Broken instead of the mismatched grey it had (which also happened to be
            // identical to Old cards' palette above, making unrelated tiles look paired instead).
            label: "Retired cards",
            count: retiredCount,
            pct: unusableShare(retiredCount),
            bg: "var(--error-bg)",
            border: "#dc2626",
            text: "var(--error-text)",
          },
        ]
      : []),
    // A "Rigs" breakdown chip used to render here on the Rig tab — removed per request: it just
    // repeated the same number already shown on the Fleet/"Rigs" card right above it (both read
    // fleet.rigs), leaving a redundant box with empty space under it whenever nothing else qualified
    // (no broken/retired rigs in view).
  ];

  const cards: SummaryCard[] = [
    {
      key: "fleet",
      icon: "layers",
      // Rig view says "Rigs"; SD cards keep "Fleet".
      label: rigView
        ? "Rigs"
        : fleet.sdCards > 0
          ? "Fleet — storage update"
          : "Fleet",
      value: n(total + hiddenDemos),
      note: hiddenDemos > 0
        ? `${n(total)} other rigs · ${n(d.usable)} usable among them`
        : unusable > 0
          ? `${n(unusable)} lost, damaged or retired · ${n(d.usable)} usable`
          : `${n(d.usable)} usable`,
      href: list(),
    },
    {
      key: "utilization",
      icon: "activity",
      label: "Utilization",
      value: pct === null ? "—" : `${pct}%`,
      note: `${n(d.outCount)} out of ${n(d.usable)} usable items`,
      href: list({
        status: rigView
          ? "pending,traveling,with_fo,with_qc,with_hardware,with_internal"
          : "pending,traveling,with_fo,with_rig,with_internal",
      }),
      meter: pct ?? 0,
    },
    {
      key: "waiting",
      icon: "inbox",
      label: "Waiting to be received",
      value: n(d.waiting),
      note:
        d.waiting > 0
          ? `Sent or traveling · oldest ${dayText(d.oldestWaitingDays)}`
          : "Nothing waiting",
      // Always opens the filtered list of items actually waiting to be received (same list a hub page
      // already opened here) — this used to go to the Receive page instead on the main dashboard, which
      // is for receiving one item at a time, not for seeing the whole list of what's waiting.
      href: list({ status: "pending,traveling" }),
    },
    {
      key: "late",
      icon: "alert",
      label: "Late items",
      value: n(d.lateCards),
      note:
        d.lateCards > 0
          ? `Over ${LATE_AFTER_HOURS} hours · oldest ${howLong(
              d.oldestLateHours ?? 0,
            )}`
          : `Nothing over ${LATE_AFTER_HOURS} hours`,
      // Opens the dashboard's own Needs attention table (every delayed card, unfiltered) when given one;
      // else the inventory list with ONLY the late items (and only this city's hubs from a city page).
      href:
        attentionHref ??
        list({
          status: "with_fo,traveling,pending",
          late: "1",
        }),
      warn: d.lateCards > 0,
    },
  ];
  const byKey = Object.fromEntries(cards.map((c) => [c.key, c])) as Record<
    string,
    SummaryCard
  >;

  // The title/icon/value/meter/note content shared by every card.
  const cardInner = (card: SummaryCard) => (
    <>
      <span className={styles.summaryTop}>
        <span className={styles.summaryLabel}>{card.label}</span>
        <span
          className={`${styles.summaryIcon} ${card.warn ? styles.summaryIconWarn : ""}`}
        >
          <Icon name={card.icon} size={18} />
        </span>
      </span>
      <span className={styles.summaryValue}>{card.value}</span>
      {card.meter !== undefined && (
        <span
          className={styles.meter}
          role="img"
          aria-label={`${card.meter}% utilization`}
        >
          <i style={{ width: `${Math.max(0, Math.min(100, card.meter))}%` }} />
        </span>
      )}
      <span className={styles.summaryNote}>{card.note}</span>
    </>
  );

  // Fleet and Utilization sit inside a plain <div> (not a Link) because they have more content below
  // the fold (the breakdown grid and, on Fleet, edit forms) — so just their title/value/note area is
  // wrapped in its own Link, same click target as before, without nesting a link inside a link.
  const cardTop = (card: SummaryCard) => (
    <Link href={card.href} style={{ display: "contents" }}>
      {cardInner(card)}
    </Link>
  );

  const waitLate = (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
        gap: 14,
        flex: "1 1 auto",
      }}
    >
      <Link href={byKey.waiting.href} className={styles.summary}>
        {cardInner(byKey.waiting)}
      </Link>
      <Link href={byKey.late.href} className={styles.summary}>
        {cardInner(byKey.late)}
      </Link>
    </div>
  );

  return (
    <section
      className={styles.summaryGrid}
      aria-label="Management summary"
      // Flexbox instead of CSS grid here on purpose: in a 2-column grid, the shorter column can end up
      // with its track height set by the taller one, which some browsers then apply to the item's own
      // box even with align-items: start, leaving a visible blank gap inside the shorter card's border
      // (e.g. "Rigs" card on the Rig tab, far shorter than Fleet on the SD card tab). Flex with
      // align-items: flex-start reliably sizes each column to its own content, no blank space.
      style={{
        display: "flex",
        flexWrap: "wrap",
        // Columns stretch to the same height (user 2026-12-21: no white space beside a short card).
        alignItems: "stretch",
        gap: 14,
        height: "auto",
        maxHeight: "none",
        overflow: "visible",
      }}
    >
      {/* Fleet — storage update (left on desktop). With no breakdown (e.g. Rigs) the Fleet card is short, so
          Waiting + Late sit under it in the left column and the two columns end level. */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: "1 1 320px",
          gap: 14,
          minWidth: 0,
        }}
      >
        <div
          className={styles.summary}
          style={{
            display: "flex",
            flexDirection: "column",
            flex: fleetDetails.length > 0 ? "1 1 auto" : "0 0 auto",
            height: "auto",
            maxHeight: "none",
            minWidth: 0,
            overflow: "visible",
          }}
        >
          {cardTop(byKey.fleet)}
          {demoCount !== undefined && (
            <span className={styles.summaryNote}>Demo rigs: <strong>{n(demoCount)}</strong> · included in total</span>
          )}

          {fleetDetails.length > 0 && (
            <span
              style={{
                display: "block",
                flexShrink: 0,
                width: "100%",
                marginTop: 12,
                paddingTop: 12,
                borderTop: "1px solid var(--edge)",
                whiteSpace: "normal",
              }}
            >
              <span
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: 8,
                }}
              >
                {fleetDetails.map((detail) => (
                  <span
                    key={detail.label}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                      padding: "8px 10px",
                      minWidth: 0,
                      border: `1px solid ${detail.border}`,
                      borderLeft: `5px solid ${detail.border}`,
                      borderRadius: 8,
                      backgroundColor: detail.bg,
                      color: detail.text,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        whiteSpace: "normal",
                      }}
                    >
                      {detail.label}
                    </span>
                    <strong
                      style={{
                        fontSize: 20,
                        lineHeight: 1.3,
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                      }}
                    >
                      {n(detail.count)}
                      {detail.pct && (
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            opacity: 0.75,
                          }}
                        >
                          {detail.pct}
                        </span>
                      )}
                    </strong>
                  </span>
                ))}
              </span>

              {/* Never silently ignore missing attributes. */}
              {fleet.storageUnknown > 0 && (
                <span style={{ display: "block", marginTop: 8, fontSize: 12 }}>
                  Unknown / other storage: {n(fleet.storageUnknown)}
                </span>
              )}

              {/* New / Old tiles removed from the dashboard on purpose (see note above) — not a sheet
                failure, so no "could not be read" message here either. */}

              {/* "Unknown / other colour" line removed per request. */}

              {/* Flag differing scopes or concurrent data changes. */}
              {scopeMismatch && (
                <span
                  style={{
                    display: "block",
                    marginTop: 8,
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  Breakdown covers {n(fleetItems.length)} items; Fleet shows{" "}
                  {n(d.total)}. Refresh the page. If this persists, check the
                  hub scope.
                </span>
              )}
            </span>
          )}
        </div>
        {fleetDetails.length === 0 && waitLate}
      </div>

      {/* Right column: Utilization on top, Waiting to be received + Late items below it (when Fleet has a breakdown). */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: "1 1 320px",
          gap: 14,
          minWidth: 0,
        }}
      >
        <div
          className={styles.summary}
          style={{
            display: "flex",
            flexDirection: "column",
            flex: "1 1 auto",
            height: "auto",
            maxHeight: "none",
            minWidth: 0,
            overflow: "visible",
          }}
        >
          {cardTop(byKey.utilization)}
          <span
            style={{
              display: "block",
              width: "100%",
              marginTop: 12,
              paddingTop: 12,
              borderTop: "1px solid var(--edge)",
              fontSize: 12,
              lineHeight: 1.5,
              color: "var(--secondary)",
              whiteSpace: "normal",
            }}
          >
            <strong>Utilization</strong> = items in use ÷ usable items.
            <br />
            <strong>In use</strong> = out of the hub: with an FO, IFO, rig team
            or internal person, or sent and not received yet.
            <br />
            <strong>Usable</strong> = every item except lost, damaged and
            retired.
          </span>
        </div>

        {fleetDetails.length > 0 && waitLate}
      </div>
    </section>
  );
}
