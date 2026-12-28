import { OPS_INCHARGES } from "./ops-incharges";

/**
 * Ops "Upload sheet" booking (QC checker tracker): reads an Excel/CSV of businesses and works out each
 * FO's reporting time.
 *
 *   FO reporting time = business start − total time
 *   total time        = road time from the city's hub to the business (Google Maps) + PREP_AND_BUFFER_MIN
 *
 * Pure helpers only (no network), so they can be tested; the road times come from lib/route-time.ts.
 */

/** 30 min to take the items at the hub + 45 min buffer. */
export const ITEMS_AT_HUB_MIN = 30;
export const BUFFER_MIN = 45;
export const PREP_AND_BUFFER_MIN = ITEMS_AT_HUB_MIN + BUFFER_MIN;
export const MAX_SHEET_ROWS = 200;

export type SheetColumn = "business" | "city" | "location" | "rigs" | "start" | "date" | "captain" | "fo" | "ic" | "note";

/** First matching rule wins, so the more specific words come first ("Business start time" is a time). */
const COLUMN_RULES: [SheetColumn, RegExp][] = [
  ["rigs", /\brigs?\b|no\.? of rig|number of rig/],
  // "Data captain name" is the business's data captain, not an FO (user, 2026-12-16): read but not used (FO names come only from the FO column).
  ["captain", /captain|\bdc\b/],
  ["fo", /^fo\b|\bfo(s)?\b|field officer/],
  ["ic", /^ic\b|\bic(s)?\b|in-?charge|\bops\b/],
  ["date", /^date\b|\bdate$|reporting date|booking date|\bday\b/],
  ["start", /start|timing|time|open|hours/],
  ["location", /location|address|lat|long|\blng\b|\blon\b|map|link|geo|pin/],
  ["city", /city|hub/],
  ["note", /note|remark|comment/],
  ["business", /business|shop|store|client|customer|outlet|site|company|brand|name/],
];

/** Headings that name a person (e.g. "Data captain name"), never the business. */
const PERSON_NAME = /captain|\bdc\b|person|contact|owner|manager|\bpoc\b|worker|staff|pro\b|driver|agent|employee|supervisor|lead\b|phone|mobile|email/;
/** How sure a "business" heading is: words like business/shop beat a bare "name". */
const businessScore = (h: string) => (/business|shop|store|client|customer|outlet|company|brand/.test(h) ? 2 : 1);

/** Words of a person's name, lower case, punctuation and extra spaces ignored. */
const nameWords = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);

/**
 * The FO a sheet's name (or phone) means: same phone (last 10 digits), else the same name ignoring case,
 * spaces and dots, else the only FO whose name has all the sheet's words (or the other way round).
 */
export function matchFo<P extends { name: string; mobile?: string }>(text: string, fos: P[]): P | undefined {
  const digits = text.replace(/\D/g, "");
  if (digits.length >= 10) {
    const byPhone = fos.find((p) => (p.mobile ?? "").replace(/\D/g, "").endsWith(digits.slice(-10)));
    if (byPhone) return byPhone;
  }
  const want = nameWords(text);
  if (!want.length) return undefined;
  const key = want.join("");
  const exact = fos.filter((p) => nameWords(p.name).join("") === key);
  if (exact.length === 1) return exact[0];
  const contains = (a: string[], b: string[]) => b.every((w) => a.includes(w));
  const loose = fos.filter((p) => {
    const have = nameWords(p.name);
    return contains(have, want) || (have.length >= 2 && contains(want, have));
  });
  return loose.length === 1 ? loose[0] : undefined;
}

export function columnOf(heading: string): SheetColumn | undefined {
  const h = heading.trim().toLowerCase();
  if (!h) return undefined;
  const c = COLUMN_RULES.find(([, re]) => re.test(h))?.[0];
  // "Data captain name", "Contact person name" …: a person, not the business (unless it says business).
  if (c === "business" && PERSON_NAME.test(h) && businessScore(h) < 2) return undefined;
  return c;
}

export interface SheetRow {
  /** Row number as the user sees it in the sheet (heading = row 1). */
  line: number;
  business: string;
  city: string;
  location: string;
  rigsRaw: string;
  startRaw: string;
  dateRaw: string;
  captain: string;
  fo: string;
  ic: string;
  note: string;
}

/** Turns the sheet's cells (heading row first) into rows. Throws a plain message when a column is missing. */
export function readSheetRows(values: string[][]): SheetRow[] {
  const headIdx = values.findIndex((r) => r.some((c) => String(c ?? "").trim()));
  if (headIdx < 0) throw new Error("The sheet is empty.");
  const head = values[headIdx].map((h) => String(h ?? ""));
  const col = new Map<SheetColumn, number>();
  let bizScore = 0;
  head.forEach((h, i) => {
    const c = columnOf(h);
    if (c === "business") {
      // The business column: the clearest business heading wins ("Business name" over "Name").
      const score = businessScore(h.trim().toLowerCase());
      if (score > bizScore) {
        col.set(c, i);
        bizScore = score;
      }
      return;
    }
    if (c && !col.has(c)) col.set(c, i);
  });
  const need: [SheetColumn, string][] = [["business", "Business name"], ["city", "City"], ["location", "Geo location"], ["rigs", "Rigs"], ["start", "Business start time"]];
  const missing = need.filter(([c]) => !col.has(c)).map(([, label]) => label);
  if (missing.length) throw new Error(`The sheet needs these columns: ${missing.join(", ")}. Download the sample sheet to see the layout.`);
  const cell = (r: string[], c: SheetColumn) => (col.has(c) ? String(r[col.get(c)!] ?? "").trim() : "");
  const locationCols = head.flatMap((h, i) => columnOf(h) === "location" ? [i] : []);
  const latitude = locationCols.find(i => /\blat(?:itude)?\b/i.test(head[i]));
  const longitude = locationCols.find(i => /\b(?:lng|lon|long|longitude)\b/i.test(head[i]));
  function locationOf(row: string[]) {
    const values = locationCols.map(i => String(row[i] ?? "").trim()).filter(Boolean);
    if (latitude !== undefined && longitude !== undefined && latitude !== longitude) {
      const pair = `${row[latitude] ?? ""}, ${row[longitude] ?? ""}`;
      if (latLngIn(pair)) return pair;
    }
    return values.find(v => latLngIn(v)) ?? values.find(v => /https?:\/\//i.test(v))
      ?? values.find(v => /[a-z]/i.test(v)) ?? values[0] ?? "";
  }
  const rows: SheetRow[] = [];
  values.slice(headIdx + 1).forEach((r, i) => {
    if (!r.some((c) => String(c ?? "").trim())) return;
    // A row with only a date (dates filled down ahead of time) is not a business: skipped (user 2026-12-21).
    const main: SheetColumn[] = ["business", "city", "location", "rigs", "start", "fo", "ic"];
    if (!main.some((c) => cell(r, c))) return;
    rows.push({
      line: headIdx + i + 2,
      business: cell(r, "business"),
      city: cell(r, "city"),
      location: locationOf(r),
      rigsRaw: cell(r, "rigs"),
      startRaw: cell(r, "start"),
      dateRaw: cell(r, "date"),
      captain: cell(r, "captain"),
      fo: cell(r, "fo"),
      ic: cell(r, "ic"),
      note: cell(r, "note"),
    });
  });
  if (rows.length > MAX_SHEET_ROWS) throw new Error(`The sheet has ${rows.length} rows; upload at most ${MAX_SHEET_ROWS} at a time.`);
  return rows;
}

/**
 * A clock time in minutes after midnight: "10:00", "10.30", "9:30 AM", "10 am", "21:15", an Excel time
 * fraction (0.4166…) or a converted Excel time ("1899-12-30T10:00:00+05:30"). A range like "10:00 - 18:00"
 * uses its start. undefined when it isn't a time.
 */
export function parseClock(raw: string): number | undefined {
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2}t(\d{2}):(\d{2})/.exec(s);
  if (iso) return Number(iso[1]) * 60 + Number(iso[2]);
  if (/^0?\.\d+$/.test(s)) {
    const m = Math.round(Number(s) * 1440);
    return m >= 0 && m < 1440 ? m : undefined;
  }
  const m = /^(\d{1,2})(?:\s*[:.]\s*(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/.exec(s);
  if (!m) return undefined;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const ap = m[3]?.replace(/\./g, "");
  if (!m[2] && !ap) return undefined; // a bare number like "10" is too unclear
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return undefined;
  return h * 60 + min;
}

/** "2026-12-16", "16-12-2026", "16/12/2026", "16.12.26" or a converted Excel date → "2026-12-16". */
export function parseDay(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
  if (!dmy) return undefined;
  const y = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
  const d = Number(dmy[1]);
  const mo = Number(dmy[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** IST "2026-12-16" + minutes after midnight (may be negative: the day before) → epoch ms. */
export function istMs(day: string, minutes: number): number {
  return Date.parse(`${day}T00:00:00+05:30`) + minutes * 60_000;
}

/** epoch ms → "2026-12-16T08:20" (IST), the datetime-local form the booking fields use. */
export function istLocal(ms: number): string {
  return new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 16);
}

export const MAX_RIGS_PER_BOOKING = 20;
export function validRigTotal(rigs: number, officers: number) {
  return Number.isInteger(rigs) && rigs >= 0 && rigs <= MAX_RIGS_PER_BOOKING * Math.max(1, officers);
}

/** Rigs shared out as evenly as possible: 3 rigs, 2 FOs → [2, 1]. */
export function splitRigs(rigs: number, fos: number): number[] {
  if (fos <= 0) return [];
  return Array.from({ length: fos }, (_, i) => Math.floor(rigs / fos) + (i < rigs % fos ? 1 : 0));
}

/** "Ravi Kumar, Anil P" / "Ravi; 98450…" → ["Ravi Kumar", "Anil P"]. */
export function splitNames(raw: string): string[] {
  return raw.split(/[,;/\n|&]+/).map((x) => x.trim()).filter(Boolean);
}

/** A position written as "12.97, 77.64" or inside a Google Maps link (…/@12.97,77.64,… or ?q=12.97,77.64 or !3d12.97!4d77.64). */
export function latLngIn(text: string): [number, number] | undefined {
  let s = text.trim();
  try { s = decodeURIComponent(s); } catch { return undefined; }
  s = s.replace(/,\+/g, ", ");
  const pats = [
    /^\(?\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/,
    /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
    /[?&](?:q|query|ll|destination|daddr)=(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/,
    /\/maps\/(?:search|place|dir\/[^/]*)\/(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/,
    /@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/,
  ];
  for (const re of pats) {
    const m = re.exec(s);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return [lat, lng];
    }
  }
  return undefined;
}

/** "1 h 40 m" / "45 m". */
export function durationText(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h} h ${String(m).padStart(2, "0")} m` : `${m} m`;
}

/** One row of the upload preview, as sent to the browser (and back when booking). */
export interface PreviewRow {
  key: string;
  line: number;
  business: string;
  city: string;
  rigInput?: string;
  hubId: string;
  cityKey: string;
  hubName: string;
  location: string;
  rigs: number;
  /** "2026-12-16T10:00" (IST), blank when the time could not be read. */
  businessLocal: string;
  mapPoint?: [number, number];
  mapError?: string;
  roadMin?: number;
  km?: number;
  totalMin?: number;
  /** "2026-12-16T08:20" (IST); Ops can change it before booking. */
  reportLocal: string;
  foOptions: SheetPick[];
  sheetFo?: string;
  foConfirmed?: boolean;
  icOptions: SheetPick[];
  sheetIc?: string;
  icConfirmed?: boolean;
  foIds: string[];
  icNames: string[];
  note: string;
  /** The address isn't on the map: no road time, so Ops types the reporting time by hand (user 2026-12-21). */
  manualTime?: boolean;
  /** Why this row can't be booked as it is (missing location, unknown city, …). */
  problems: string[];
}

export interface PreviewResult {
  availableIcs?: string[];
  rows: PreviewRow[];
  error?: string;
  fileName?: string;
}

export interface BookResult {
  booked: string[];
  failed: { key: string; message: string }[];
  message: string;
}

/** Who can be picked as Ops in-charge: people with the IC role, and the people linked to IC logins. */
export function icNames(
  people: { person_id: string; name: string; role: string; active: string }[],
  users: { person_id: string; role: string; secondary_role: string; active: string }[],
  me?: string,
): string[] {
  const icIds = new Set(users.filter((u) => u.active !== "false" && (u.role === "ic" || u.secondary_role === "ic")).map((u) => u.person_id));
  const names = people.filter((p) => p.active !== "false" && (p.role === "ic" || icIds.has(p.person_id))).map((p) => p.name.trim());
  names.push(...OPS_INCHARGES.map((x) => x.name));
  if (me) names.push(me.trim());
  return [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** The IC list name for what Ops wrote in the sheet: the full name, the short name, the email, or a first name only one IC has. */
export function matchIc(text: string, ics: string[]): string | undefined {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!t) return undefined;
  const exact = ics.find((n) => n.toLowerCase() === t);
  if (exact) return exact;
  const r = OPS_INCHARGES.find((x) => x.email === t || x.alias.toLowerCase().replace(/\s+/g, " ") === t || x.email.split("@")[0] === t);
  if (r) return r.name;
  const first = ics.filter((n) => n.toLowerCase().split(" ")[0] === t);
  return first.length === 1 ? first[0] : undefined;
}

/** The IC name for a login email, if that person is on the IC list. */
export function icForEmail(email: string): string | undefined {
  return OPS_INCHARGES.find((x) => x.email === email.trim().toLowerCase())?.name;
}

/** Other names people write for the same city. */
const CITY_ALIASES: Record<string, string> = {
  bengaluru: "bangalore", blr: "bangalore", mysuru: "mysore", mangaluru: "mangalore", kalaburagi: "gulbarga",
  hyd: "hyderabad", hyderbad: "hyderabad", manglore: "mangalore", gurugram: "gurgaon", kolar: "kolar",
};
const norm = (s: string) => {
  const n = s.toLowerCase().replace(/[^a-z]/g, "");
  return CITY_ALIASES[n] ?? n;
};
export const bookingCityKey = norm;
/** Same city, allowing aliases and up to 2 typos (same first letter). Used to match the hub sheet too. */
export function sameCity(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && x[0] === y[0] && (x === y || editDistance(x, y) <= 2);
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The hub a booking for this city goes to: the active hub named like the city, else its central/first one. Small typos allowed. */
export function hubForCity<H extends { hub_id: string; name: string; city: string; active: string; is_central: string }>(hubs: H[], city: string): H | undefined {
  const active = hubs.filter((h) => h.active !== "false");
  const inCity = active.filter((h) => sameCity(h.city || h.name, city));
  return inCity.find((h) => norm(h.name) === norm(h.city || h.name)) ?? inCity.find((h) => h.is_central === "true") ?? inCity[0];
}

export type SheetPick = { label: string; value: string; candidates?: string[] };

/** Accept unique full names, phone numbers and unambiguous FO first names. Keep the sheet label even for an explicit roster alias. */
export function sheetPicks(fo: string, ic: string, fos: { name: string; mobile?: string; person_id: string }[], ics: string[]) {
  const names = (raw: string) => splitNames(raw.replace(/\bn\/a\b/gi, "")).filter(label =>
    label.length <= 120 && /[\p{L}\d]/u.test(label) && !/^(na|none|null|nil|tbd|unknown|pending|not assigned|not available|0)$/i.test(label));
  const key = (s: string) => s.toLowerCase().replace(/[.\s]+/g, "");
  function options(raw: string, resolve: (label: string) => string | undefined) {
    const picks: SheetPick[] = [];
    for (const label of names(raw)) {
      const value = resolve(label) ?? "";
      if (!picks.some(p => value ? p.value === value : p.label === label)) picks.push({ label, value });
    }
    return picks;
  }
  const foOptions: SheetPick[] = [];
  for (const label of new Set(names(fo))) {
    const digits = label.replace(/\D/g, "");
    const phone = /^[+\d\s()-]+$/.test(label) && digits.length >= 10;
    const short = /^\p{L}{3,}$/u.test(label);
    const target = key(label);
    const matches = fos.filter(p => {
      if (phone) return (p.mobile ?? "").replace(/\D/g, "").endsWith(digits.slice(-10));
      if (!target) return false;
      return key(p.name) === target || (short && p.name.trim().toLowerCase().split(/[.\s]+/)[0] === target);
    });
    const value = matches.length === 1 ? matches[0].person_id : "";
    if (value && foOptions.some(p => p.value === value)) continue;
    foOptions.push({ label, value, ...(matches.length > 1 ? { candidates: matches.map(p => p.person_id) } : {}) });
  }
  const icOptions = options(ic, label => {
    const matches = ics.filter(name => key(label) && key(name) === key(label));
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
    const aliases = OPS_INCHARGES.filter(p => key(p.alias) === key(label) || p.email === label.toLowerCase());
    if (aliases.length === 1 && ics.includes(aliases[0].name)) return aliases[0].name;
  });
  return { foOptions, icOptions };
}

export function uploadFoCount(row: Pick<PreviewRow, "foConfirmed" | "foIds" | "foOptions">) {
  return row.foConfirmed ? row.foIds.length : row.foOptions.length;
}

export function uploadStatus(row: Pick<PreviewRow, "foConfirmed" | "icConfirmed" | "foIds" | "icNames" | "foOptions" | "icOptions" | "problems" | "reportLocal">) {
  if (row.problems.length || !row.reportLocal) return "blocked";
  if (!row.foConfirmed && row.foOptions.some(p => !p.value)) return "need";
  if (!uploadFoCount(row) || !(row.icConfirmed ? row.icNames.length : row.icOptions.length)) return "need";
  return "ready";
}
