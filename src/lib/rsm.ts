import type { Item, Person, Role } from "./schema";
import type { Store } from "./store";

/**
 * RSM (regional sales manager) DEMO RIGS (requested 2026-12-17):
 *   Admin or a demo rig manager → RSM       only QC-passed / RTD rigs from stock (status "Sent to RSM")
 *   RSM receives                            only the rigs sent to them (status "With RSM", held by that RSM)
 *   RSM                         → manager   only rigs they hold; that manager (or an admin, or an IM at that
 *                                           hub) then receives them into stock as usual
 *   RSM                         → RSM       a hand-off of rigs they hold; the other RSM receives them
 *   RSM                         → QC team   a faulty rig they hold, with a note on the fault; QC receives it
 *                                           at Bangalore as usual (it then leaves the Demo rigs page)
 * Every rig with an RSM is a demo rig: RSMs never handle SD cards, mobiles or power banks.
 *
 * Demo rig managers are the active People rows with the "Demo rig manager" tick (people.demo_rig_manager =
 * "true"), set by an admin on the People page. Varun Kamath was ticked once when the column was added
 * (db/schema.sql); after that only the tick counts, never the name.
 */

/**
 * Demo rigs are the rigs whose ID starts with "IC-D" (user, 2026-12-21). They are usually "With internal" (with
 * Varun / the internal team) rather than in stock, so Admin or a demo rig manager may send one to an RSM straight
 * from there, without receiving it into stock first.
 */
export const isDemoRigId = (id: string) => /^IC-D/i.test(id.trim());
export const sendableToRsm = (i: Pick<Item, "item_id" | "item_type" | "status">) =>
  i.status === "in_stock" || (i.item_type === "rig" && i.status === "with_internal" && isDemoRigId(i.item_id));

/** True when this People row is ticked as a demo rig manager and is active. */
export const isManagerRow = (p: Person | undefined): boolean =>
  !!p && p.active !== "false" && p.demo_rig_manager === "true";

/** True when this person is a demo rig manager. */
export function isDemoRigManager(people: readonly Person[], personId: string | undefined): boolean {
  if (!personId) return false;
  return isManagerRow(people.find((x) => x.person_id === personId));
}

/**
 * May open the Demo rigs page and send demo rigs to RSMs: only a demo rig viewer (Varun's login, mjoshi@,
 * asaikia@; user 2026-12-21), never other admins, and never in the RSM role.
 */
export function canManageDemoRigs(user: { role: Role; personId?: string; email?: string | null }, people: readonly Person[]): boolean {
  return user.role !== "rsm" && isDemoRigViewer(user, people);
}

/** The demo rig managers' People rows (an RSM sends rigs back to one of them). */
export function demoRigManagers(people: readonly Person[]): Person[] {
  return people.filter(isManagerRow);
}

/**
 * Varun: the RSMs' default sender (user, 2026-12-21). Every demo rig an RSM takes comes from him and every return
 * goes back to him. The first ticked demo rig manager, else the active person named Varun Kamath.
 */
export function varunOf(people: readonly Person[]): Person | undefined {
  return demoRigManagers(people)[0] ?? people.find((p) => p.active !== "false" && /^varun kamath$/i.test(p.name.trim()));
}

/**
 * PRIVACY (user, 2026-12-21): demo rigs, their movements and every detail are seen only by Varun's login and these
 * two emails — not by other admins. The store hides IC-D rigs from everyone else (lib/store/demo-privacy.ts).
 */
export const DEMO_RIG_VIEWER_EMAILS = ["mjoshi@ailabs.instawork.com", "asaikia@ailabs.instawork.com"];

/** True for Varun's login (or a ticked demo rig manager's) and the DEMO_RIG_VIEWER_EMAILS. */
export function isDemoRigViewer(user: { email?: string | null; personId?: string }, people: readonly Person[]): boolean {
  if (DEMO_RIG_VIEWER_EMAILS.includes(String(user.email ?? "").trim().toLowerCase())) return true;
  if (!user.personId) return false;
  return user.personId === varunOf(people)?.person_id || isDemoRigManager(people, user.personId);
}

/** Demo rig statuses: sent to an RSM (not received yet), or with an RSM. */
export const RSM_STATUSES = ["pending_rsm", "with_rsm"] as const;
export const isWithRsm = (i: Pick<Item, "status">) => (RSM_STATUSES as readonly string[]).includes(i.status);

/** Whole days from an IST timestamp to now (0 on the same day). */
export function daysSince(at: string | undefined, now = Date.now()): number {
  const t = Date.parse(at ?? "");
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : 0;
}

/** A demo rig held this many days or more is flagged. */
export const LONG_HELD_DAYS = 30;

/** One demo rig with an RSM, or on its way to one (Demo rigs page, its Excel, the RSM's My dashboard). */
export interface DemoRigRow {
  itemId: string;
  brandModel: string;
  rsmId: string;
  rsm: string;
  city: string;
  state: "with" | "on_way";
  stateLabel: string;
  since: string; // IST timestamp of the send (on the way) or the receive (with the RSM)
  days: number;
  sentBy: string;
  qc: string; // latest QC result code
}

/**
 * Builds the rows from the rig items and each rig's latest event (by last_event_id), newest-held first.
 * The latest event is the send (on the way) or the receive (with RSM); both carry the sender in from_person.
 */
export function demoRigRows(
  items: readonly Item[],
  lastEvents: ReadonlyMap<string, { occurred_at?: string; from_person?: string; from_id?: string }>,
  people: readonly Person[],
  hubs: readonly { hub_id: string; name: string; city?: string }[],
  latestQc: ReadonlyMap<string, string>,
  now = Date.now(),
): DemoRigRow[] {
  const person = new Map(people.map((p) => [p.person_id, p]));
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const rows: DemoRigRow[] = [];
  for (const i of items) {
    if (i.item_type !== "rig" || !isWithRsm(i)) continue;
    const e = lastEvents.get(i.last_event_id);
    const since = e?.occurred_at || i.updated_at || "";
    const holder = person.get(i.current_holder);
    const onWay = i.status === "pending_rsm";
    rows.push({
      itemId: i.item_id,
      brandModel: [i.brand, i.model].filter(Boolean).join(" "),
      rsmId: i.current_holder,
      rsm: holder?.name ?? i.current_holder,
      city: hubCity.get(i.current_hub) ?? (holder ? (hubCity.get(holder.hub) ?? "") : ""),
      state: onWay ? "on_way" : "with",
      stateLabel: onWay ? "On the way" : "With RSM",
      since,
      days: daysSince(since, now),
      // Passed on by another RSM (not sent from stock): marked so the hand-off is visible.
      sentBy: `${(e?.from_person || (e?.from_id ? (person.get(e.from_id)?.name ?? e.from_id) : "") || "—").trim()}${
        e?.from_id && person.get(e.from_id)?.role === "rsm" ? " (RSM hand-off)" : ""
      }`,
      qc: latestQc.get(i.item_id) || "qc_pending",
    });
  }
  return rows.sort((a, b) => b.days - a.days || a.rsm.localeCompare(b.rsm) || a.itemId.localeCompare(b.itemId));
}

/**
 * Filters for the Demo rigs page (and its Excel): RSM, city, state ("with" | "on_way" | "long"), QC result
 * ("pass" | "repaired" (RTD) | "fail" | "qc_pending"), rig search.
 */
export interface DemoRigFilters {
  rsm: string;
  city: string;
  state: string;
  qc: string;
  q: string;
}

/** A rig with no pass, RTD or fail result counts as QC pending (matches how the page labels it). */
const QC_RESULTS = new Set(["pass", "repaired", "fail"]);
const qcMatches = (qc: string, want: string) => (want === "qc_pending" ? !QC_RESULTS.has(qc) : qc === want);

/** The state and QC values the Demo rigs filters offer (the page's dropdowns). */
export const DEMO_RIG_STATE_FILTERS = ["with", "on_way", "long"] as const;
export const DEMO_RIG_QC_FILTERS = ["pass", "repaired", "fail", "qc_pending"] as const;

/** How a city filter is compared with a rig's city: case and surrounding/repeated spaces ignored. */
const cityKey = (c: string) => c.trim().replace(/\s+/g, " ").toLowerCase();

/** A filter value cleanDemoRigFilters dropped, by which filter it was on. */
export type IgnoredDemoRigFilter = { key: "rsm" | "city" | "state" | "qc"; value: string };

/**
 * The dropdown wording for each state and QC value. The page builds its options from these lists, so a
 * dropdown can only offer a value cleanDemoRigFilters accepts, and the Record types make adding a value
 * to a list without a label (or a label without a value) a type error.
 */
export const DEMO_RIG_STATE_LABELS: Record<(typeof DEMO_RIG_STATE_FILTERS)[number], string> = {
  with: "With RSM",
  on_way: "On the way",
  long: `Over ${LONG_HELD_DAYS} days`,
};
export const DEMO_RIG_QC_LABELS: Record<(typeof DEMO_RIG_QC_FILTERS)[number], string> = {
  pass: "QC passed",
  repaired: "RTD",
  fail: "QC failed",
  qc_pending: "QC pending",
};

/**
 * Drops a state or QC value the filters don't offer (an old or mistyped link like ?qc=passed), so it means
 * "no filter" rather than "no rigs". Given the demo rig rows, it also drops an RSM or city no rig row has (a
 * removed RSM's id in an old link, a mistyped city), since the dropdown can't show it and would read
 * "All RSMs"/"All cities" over an empty list. The page and its Excel both use this, and the page names what
 * it ignored.
 */
export function cleanDemoRigFilters(
  f: DemoRigFilters,
  rows?: readonly Pick<DemoRigRow, "rsmId" | "city">[],
): { filters: DemoRigFilters; ignored: IgnoredDemoRigFilter[] } {
  const ignored: IgnoredDemoRigFilter[] = [];
  const filters = { ...f };
  if (rows && filters.rsm && !rows.some((r) => r.rsmId === filters.rsm)) {
    ignored.push({ key: "rsm", value: filters.rsm });
    filters.rsm = "";
  }
  if (rows && filters.city) {
    // Case and spaces don't matter (?city=bangalore, " Bangalore "): the link's city becomes the rigs' own
    // spelling, so the dropdown shows it selected and the Excel link carries it.
    const want = cityKey(filters.city);
    const match = rows.find((r) => r.city && cityKey(r.city) === want);
    if (match) filters.city = match.city;
    else {
      ignored.push({ key: "city", value: filters.city });
      filters.city = "";
    }
  }
  if (filters.state && !(DEMO_RIG_STATE_FILTERS as readonly string[]).includes(filters.state)) {
    ignored.push({ key: "state", value: filters.state });
    filters.state = "";
  }
  if (filters.qc && !(DEMO_RIG_QC_FILTERS as readonly string[]).includes(filters.qc)) {
    ignored.push({ key: "qc", value: filters.qc });
    filters.qc = "";
  }
  return { filters, ignored };
}

/** The page's note for a filter value cleanDemoRigFilters ignored. */
export function ignoredDemoRigFilterNote({ key, value }: IgnoredDemoRigFilter): string {
  if (key === "rsm") return `Ignored RSM filter “${value}”: no demo rig is with that RSM, so showing all RSMs.`;
  if (key === "city") return `Ignored city filter “${value}”: no demo rig is in that city, so showing all cities.`;
  return key === "qc"
    ? `Ignored unknown QC result filter “${value}”: showing all QC results.`
    : `Ignored unknown state filter “${value}”: showing all states.`;
}

/**
 * Rows matching the filters. `rows` must be every demo rig row (as the page and Excel pass): an unknown state
 * or QC value, or an RSM or city none of these rows has, is ignored (see cleanDemoRigFilters).
 */
export function filterDemoRigs(rows: readonly DemoRigRow[], raw: DemoRigFilters): DemoRigRow[] {
  const f = cleanDemoRigFilters(raw, rows).filters;
  const q = f.q.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (!f.rsm || r.rsmId === f.rsm) &&
      (!f.city || cityKey(r.city) === cityKey(f.city)) &&
      (!f.state || (f.state === "long" ? r.state === "with" && r.days >= LONG_HELD_DAYS : r.state === f.state)) &&
      (!f.qc || qcMatches(r.qc, f.qc)) &&
      (!q || r.itemId.toLowerCase().includes(q) || r.brandModel.toLowerCase().includes(q)),
  );
}

/** True when this event is an RSM sending a rig to the QC team (a faulty demo rig; its note says what is wrong). */
export function isRsmFaultSend(
  e: { from_id?: string; status_after?: string } | undefined,
  people: readonly Pick<Person, "person_id" | "role">[],
): boolean {
  return !!e && e.status_after === "pending_qc" && !!e.from_id && people.some((p) => p.person_id === e.from_id && p.role === "rsm");
}

/** A faulty demo rig an RSM sent to the QC team, still with QC (Demo rigs page). */
export interface RsmFaultyRow {
  itemId: string;
  brandModel: string;
  rsm: string;
  sentAt: string;
  fault: string;
  state: "on_way" | "with_qc";
  qcPerson: string;
}

/**
 * Rigs still with the QC team (sent or received) whose latest send to QC was by an RSM, newest first.
 * `sends` holds each rig's latest event that sent it to QC (status_after "pending_qc"), keyed by item id.
 */
export function rsmFaultyRows(
  items: readonly Item[],
  sends: ReadonlyMap<string, { occurred_at?: string; from_id?: string; from_person?: string; note?: string; status_after?: string }>,
  people: readonly Person[],
): RsmFaultyRow[] {
  const person = new Map(people.map((p) => [p.person_id, p]));
  const rows: RsmFaultyRow[] = [];
  for (const i of items) {
    if (i.item_type !== "rig" || (i.status !== "pending_qc" && i.status !== "with_qc")) continue;
    const e = sends.get(i.item_id);
    if (!e || !isRsmFaultSend(e, people)) continue;
    rows.push({
      itemId: i.item_id,
      brandModel: [i.brand, i.model].filter(Boolean).join(" "),
      rsm: (e.from_person || person.get(e.from_id ?? "")?.name || e.from_id || "—").trim(),
      sentAt: e.occurred_at ?? "",
      fault: (e.note ?? "").trim(),
      state: i.status === "pending_qc" ? "on_way" : "with_qc",
      qcPerson: i.status === "with_qc" ? (person.get(i.current_holder)?.name ?? i.current_holder) : "",
    });
  }
  return rows.sort((a, b) => b.sentAt.localeCompare(a.sentAt) || a.itemId.localeCompare(b.itemId));
}

/**
 * Faulty demo rigs RSMs sent to QC that QC still has: reads only the latest send-to-QC event of the rigs QC
 * holds right now (never the whole history).
 */
export async function loadRsmFaultyRigs(store: Store, items: readonly Item[], people: readonly Person[]): Promise<RsmFaultyRow[]> {
  const rsmIds = people.filter((p) => p.role === "rsm").map((p) => p.person_id);
  const atQc = items.filter((i) => i.item_type === "rig" && (i.status === "pending_qc" || i.status === "with_qc"));
  if (!rsmIds.length || !atQc.length) return [];
  const ids = atQc.map((i) => i.item_id);
  const sends = await store.latestPerItem({ itemIds: ids, statuses: ["pending_qc"] }, { by: "seq", itemIds: ids });
  return rsmFaultyRows(atQc, sends, people);
}

/**
 * Loads every demo rig row, reading only the demo rigs' latest events (never the whole history).
 * `withFaulty`: also the faulty demo rigs RSMs sent to QC that QC still has (Demo rigs page).
 */
export async function loadDemoRigRows(
  store: Store,
  opts: { withFaulty?: boolean } = {},
): Promise<{ rows: DemoRigRow[]; people: Person[]; faulty: RsmFaultyRow[] }> {
  const [items, people, hubs, qcChecks] = await Promise.all([
    store.list("items"),
    store.list("people"),
    store.list("hubs"),
    store.list("qc_checks"),
  ]);
  const demo = items.filter((i) => i.item_type === "rig" && isWithRsm(i));
  const [events, faulty] = await Promise.all([
    demo.length ? store.getEventsByIds(demo.map((i) => i.last_event_id).filter(Boolean)) : Promise.resolve([]),
    opts.withFaulty ? loadRsmFaultyRigs(store, items, people) : Promise.resolve([]),
  ]);
  const lastEvents = new Map(events.map((e) => [e.event_id, e]));
  const latestQc = new Map<string, string>();
  for (const c of qcChecks) latestQc.set(c.item_id, c.qc_status);
  return { rows: demoRigRows(demo, lastEvents, people, hubs, latestQc), people, faulty };
}
