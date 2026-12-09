import { google } from "googleapis";
import { googlePrivateKey } from "./google-key";

/**
 * Read-only "Hub details" Google Sheet for the admin Hub Overview page (/dashboard/hub-overview).
 *
 * Settings, both optional:
 *   HUB_SHEET_ID   the sheet's ID (default below, the sheet ops shared)
 *   HUB_SHEET_TAB  tab to read (default: the first tab)
 *
 * Share the sheet with GOOGLE_SERVICE_ACCOUNT_EMAIL as Viewer.
 *
 * The sheet's columns are expected to grow over time, so nothing here depends on a fixed layout:
 * the first column (or one headed City / Location / Hub) names the city, and every other column is
 * sorted into a section of the page by words in its heading (see SECTION_RULES). A column whose
 * heading matches nothing still shows, under "Other details". Rows are matched to the app's cities by
 * name, allowing small spelling differences ("Manglore" → Mangalore).
 */

const DEFAULT_SHEET_ID = "1pF-ev-08os_dGEw9PIhiM9Vzu7AmqFP4sHNfHhm-AIw";
const TTL_MS = 5 * 60 * 1000;
const SHEET_TIMEOUT_MS = 10000;

export type HubSection =
  | "address"
  | "map"
  | "rent"
  | "owner"
  | "im"
  | "capacity"
  | "team"
  | "facilities"
  | "photos"
  | "audits"
  | "other";

/** First matching rule wins, so the more specific words come first. */
const SECTION_RULES: [HubSection, RegExp][] = [
  ["audits", /audit/],
  ["map", /\blat\b|latitude|\blang\b|\blong\b|longitude|\blng\b|map|coordinat|gps/],
  ["photos", /photo|picture|image|pic\b|room|kitchen|waiting|parking|washroom|toilet|bedroom|video tour/],
  ["rent", /rent|cost|price|deposit|lease/],
  ["owner", /owner|landlord/],
  ["im", /\bim\b|inventory manager/],
  ["capacity", /max|cap(p)?ing|night|shift|capacity|readiness/],
  ["team", /captain|\bqa\b|\bic\b|team|lead|supervisor|manager/],
  ["facilities", /facilit|tea|juice|wheeler|bike|water|first aid|fire|wi-?fi|internet|cctv|camera|ac\b|power backup|generator/],
  ["address", /address|location|area|pincode|pin code|landmark/],
];

export interface HubField {
  heading: string;
  value: string;
  section: HubSection;
}

export interface HubSheetRow {
  /** City as written in the sheet. */
  city: string;
  fields: HubField[];
}

export interface HubSheet {
  rows: HubSheetRow[];
  /** Set when the sheet could not be read; the page shows it instead of failing. */
  error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out ${what} (over ${ms / 1000}s).`)), ms)),
  ]);
}

export function sectionOf(heading: string): HubSection {
  const h = heading.toLowerCase();
  for (const [section, re] of SECTION_RULES) if (re.test(h)) return section;
  return "other";
}

/** Turn a sheet's raw values (first row = headings) into rows. Exported for tests. */
export function parseHubSheet(values: string[][]): HubSheetRow[] {
  const [head = [], ...body] = values;
  const headings = head.map((h) => String(h ?? "").trim());
  let cityCol = headings.findIndex((h) => /^(city|location|hub|hub name|city name)$/i.test(h));
  if (cityCol < 0) cityCol = 0;
  const rows: HubSheetRow[] = [];
  for (const r of body) {
    const city = String(r[cityCol] ?? "").trim();
    if (!city) continue;
    const fields: HubField[] = [];
    headings.forEach((heading, i) => {
      if (i === cityCol || !heading) return;
      const value = String(r[i] ?? "").trim();
      fields.push({ heading, value, section: sectionOf(heading) });
    });
    rows.push({ city, fields });
  }
  return rows;
}

let cache: { at: number; data: HubSheet } | undefined;
let inFlight: Promise<HubSheet> | undefined;

async function fetchSheet(): Promise<HubSheet> {
  try {
    const auth = new google.auth.JWT({
      email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      key: googlePrivateKey(),
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    const sheets = google.sheets({ version: "v4", auth });
    const spreadsheetId = process.env.HUB_SHEET_ID || DEFAULT_SHEET_ID;
    let tab = process.env.HUB_SHEET_TAB || "";
    if (!tab) {
      const meta = await withTimeout(
        sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties.title" }),
        SHEET_TIMEOUT_MS,
        "opening the hub sheet",
      );
      tab = meta.data.sheets?.[0]?.properties?.title ?? "Sheet1";
    }
    const res = await withTimeout(
      sheets.spreadsheets.values.get({ spreadsheetId, range: `'${tab.replace(/'/g, "''")}'` }),
      SHEET_TIMEOUT_MS,
      "reading the hub sheet",
    );
    return { rows: parseHubSheet((res.data.values ?? []) as string[][]) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[hub-sheet] Could not read the hub sheet:", message);
    return { rows: [], error: message };
  }
}

/** The hub sheet, read at most every 5 minutes (a failed read is retried on the next page load). */
export async function readHubSheet(): Promise<HubSheet> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data;
  inFlight ??= fetchSheet().finally(() => {
    inFlight = undefined;
  });
  const data = await inFlight;
  if (!data.error) cache = { at: Date.now(), data };
  return data;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The sheet row for a city, allowing a spelling difference of up to 2 letters (same first letter). */
export function rowForCity(rows: HubSheetRow[], city: string): HubSheetRow | undefined {
  const want = norm(city);
  if (!want) return undefined;
  let best: HubSheetRow | undefined;
  let bestD = 3;
  for (const r of rows) {
    const got = norm(r.city);
    // Same first letter required, so "Bangalore" never picks up "Manglore".
    if (!got || got[0] !== want[0]) continue;
    const d = got === want ? 0 : distance(got, want);
    if (d < bestD) {
      best = r;
      bestD = d;
    }
  }
  return best;
}

/** "13.07,75.00" or 17°27'31.3"N 78°23'18.6"E → [lat, lng]; undefined if it isn't a position. */
export function parseLatLng(raw: string): [number, number] | undefined {
  const s = raw.trim();
  const dec = s.match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (dec) return [Number(dec[1]), Number(dec[2])];
  const dms = [...s.matchAll(/(\d+(?:\.\d+)?)°\s*(\d+(?:\.\d+)?)?'?\s*(\d+(?:\.\d+)?)?"?\s*([NSEW])/gi)];
  if (dms.length === 2) {
    const val = (m: RegExpMatchArray) => {
      const v = Number(m[1]) + Number(m[2] ?? 0) / 60 + Number(m[3] ?? 0) / 3600;
      return /[SW]/i.test(m[4]) ? -v : v;
    };
    const a = val(dms[0]);
    const b = val(dms[1]);
    return /[NS]/i.test(dms[0][4]) ? [a, b] : [b, a];
  }
  return undefined;
}
