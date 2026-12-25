/**
 * TRAVEL DESK dashboard (/travel): the "MMT Bookings" tab of the Travel Desk Expenses Google Sheet, worked
 * into the Travel Expense Analytics Report (user's design, 2026-12-18). Pure helpers only, so the page's
 * browser code, the Excel download and scripts/test-mmt.mts all count the same way. The sheet is read in
 * lib/mmt-sheet.ts.
 */

export interface MmtRow {
  /** Sheet row number (2 = first data row). */
  row: number;
  sl: string;
  /** YYYY-MM-DD */
  date: string;
  by: string;
  /** Upper-case city codes as typed (BLR, PUN, INDORE…). */
  from: string;
  to: string;
  /** "Travel" or "Stay". */
  ts: string;
  /** Flight / Cab / Hotel / Airbnb / Bus… as typed (tidied). */
  mode: string;
  amount: number;
  paid: string;
  ifo: string;
  /**
   * The travellers' roles (ifo / im / ic / fo …). From the sheet's "Role" column when it has one and the row
   * is filled in; otherwise worked out by matching the names in the IFO column to Manage people (withRoles).
   */
  roles: string[];
}

/** Role filter on the report (user, 2026-12-19). */
export const ROLE_FILTERS: [string, string][] = [
  ["ifo", "IFO"],
  ["im", "IM"],
  ["ic", "IC"],
];
const ROLE_WORDS = ["ifo", "im", "ic", "fo", "rsm", "qc"];

/** Roles written in a cell: "IFO", "IM, IC", "Ravindra (IM)" → ["ifo"], ["im","ic"], ["im"]. */
export function rolesIn(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  return [...new Set(words.filter((w) => ROLE_WORDS.includes(w)))];
}

const squash = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

/**
 * The roles of the people named in one IFO cell ("Chandu , sathish", "Ravindra (IM)"). Each name: a role in
 * brackets wins; else an active person in Manage people with the same name (spaces ignored); else people whose
 * name starts with it or contains it as whole words, only when they all have one role. Unknown names add nothing.
 */
export function travellerRoles(cell: string, people: { name: string; role: string; active?: string }[]): string[] {
  return matchTraveller(cell, travellerIndex(people));
}

// One roster per report, not a new normalised roster for every spelling in the sheet.
function travellerIndex(people: { name: string; role: string; active?: string }[]) {
  const exact = new Map<string, Set<string>>();
  const active = [];
  for (const p of people) {
    if (String(p.active ?? "").toLowerCase() === "false") continue;
    const n = squash(p.name);
    const flat = n.replace(/ /g, "");
    active.push({ flat, words: ` ${n} `, role: p.role });
    if (!exact.has(flat)) exact.set(flat, new Set());
    exact.get(flat)!.add(p.role);
  }
  return { active, exact };
}

function matchTraveller(cell: string, { active, exact }: ReturnType<typeof travellerIndex>): string[] {
  const out = new Set<string>();
  for (const part of cell.split(/[,&\/;+]| and /i)) {
    const tagged = /\(([^)]*)\)/.exec(part);
    const tag = tagged ? rolesIn(tagged[1]) : [];
    if (tag.length) {
      tag.forEach((r) => out.add(r));
      continue;
    }
    const q = squash(part);
    if (!q) continue;
    const flat = q.replace(/ /g, "");
    const roles = exact.get(flat) ?? new Set(active
      .filter((p) => p.flat.startsWith(flat) || p.words.includes(` ${q} `))
      .map((p) => p.role));
    if (roles.size === 1) out.add([...roles][0]);
  }
  return [...out];
}

/** Rows with roles filled in from Manage people where the sheet gave none. New objects; the input is not changed. */
export function withRoles(rows: MmtRow[], people: { name: string; role: string; active?: string }[]): MmtRow[] {
  const index = travellerIndex(people);
  const memo = new Map<string, string[]>();
  return rows.map((r) => {
    if (r.roles.length) return r;
    if (!memo.has(r.ifo)) memo.set(r.ifo, matchTraveller(r.ifo, index));
    return { ...r, roles: memo.get(r.ifo)! };
  });
}

export type MmtKind = "flight" | "cab" | "stay" | "airbnb" | "baggage";
export const KINDS: [MmtKind, string][] = [
  ["flight", "Flight"],
  ["cab", "Cab"],
  ["stay", "Hotel / Stay"],
  ["airbnb", "Airbnb"],
  ["baggage", "Baggage"],
];

export type PayKind = "wallet" | "card" | "other";

const tidy = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

/** "12/17/2026" (month/day/year, as the sheet writes it) → "2026-12-17"; "" when not a date. */
export function mmtDate(v: string): string {
  const s = tidy(v);
  const iso = s.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const m = s.match(/^([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})$/);
  if (!m) return "";
  const [, mo, d, y] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return "";
  return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** "12,981" / "₹7116" → number; NaN when not a number. */
export function mmtAmount(v: string): number {
  const s = tidy(v).replace(/[,₹\s]/g, "");
  return /^-?[0-9]+(\.[0-9]+)?$/.test(s) ? Number(s) : NaN;
}

/**
 * The tab's rows (header first) → bookings. Columns are found by heading, so a moved column still reads:
 * Date, Booking Done By, From, To, Travel / Stay, Flight / Cab, Amount, Sent Through, IFO. Rows without a
 * date or an amount are skipped (blank lines, notes).
 */
export function parseMmt(values: string[][]): MmtRow[] {
  return readMmt(values).rows;
}

/** Same as parseMmt, plus the SL numbers of rows that have an amount but no readable date (not counted). */
export function readMmt(values: string[][]): { rows: MmtRow[]; undated: string[] } {
  const header = (values[0] ?? []).map((h) => tidy(h).toLowerCase());
  const col = (re: RegExp, fallback: number) => {
    const i = header.findIndex((h) => re.test(h));
    return i >= 0 ? i : fallback;
  };
  const c = {
    sl: col(/^sl/, 0),
    date: col(/^date/, 1),
    by: col(/booking done by|booked by/, 2),
    from: col(/^from/, 3),
    to: col(/^to$/, 4),
    ts: col(/travel.*stay/, 5),
    mode: col(/flight.*cab|^mode/, 6),
    amount: col(/^amount/, 8),
    paid: col(/sent through|paid/, 9),
    ifo: col(/^ifo/, 10),
    // Optional: a "Role" column the travel desk may add (IFO / IM / IC). No fallback position.
    role: header.findIndex((h) => /^role/.test(h)),
  };
  const rows: MmtRow[] = [];
  const undated: string[] = [];
  values.slice(1).forEach((r, i) => {
    const date = mmtDate(r[c.date] ?? "");
    const amount = mmtAmount(r[c.amount] ?? "");
    if (!Number.isFinite(amount)) return;
    if (!date) {
      undated.push(tidy(r[c.sl]) || `row ${i + 2}`);
      return;
    }
    rows.push({
      row: i + 2,
      sl: tidy(r[c.sl]),
      date,
      by: tidy(r[c.by]) || "—",
      from: tidy(r[c.from]).toUpperCase(),
      to: tidy(r[c.to]).toUpperCase(),
      ts: tidy(r[c.ts]),
      mode: tidy(r[c.mode]),
      amount,
      paid: tidy(r[c.paid]),
      ifo: tidy(r[c.ifo]),
      roles: c.role >= 0 ? rolesIn(tidy(r[c.role])) : [],
    });
  });
  return { rows, undated };
}

/** Expense type. Anything not flight / cab / Airbnb / baggage (hotel, bus, a stay…) counts as Hotel / Stay. */
export function kindOf(r: Pick<MmtRow, "mode" | "ts">): MmtKind {
  const m = r.mode.toLowerCase();
  if (m.includes("flight")) return "flight";
  if (m.includes("cab")) return "cab";
  if (m.includes("airbnb")) return "airbnb";
  if (m.includes("bag")) return "baggage";
  return "stay";
}

/** Payment method: the MMT Wallet, a card (any "card" or ICICI), or other (paid by a person). */
export function payOf(paid: string): PayKind {
  if (/mmt\s*wallet/i.test(paid)) return "wallet";
  if (/card|icic/i.test(paid)) return "card";
  return "other";
}

const CITY: Record<string, string> = {
  BLR: "Bangalore",
  PUN: "Pune",
  BHO: "Bhopal",
  HYD: "Hyderabad",
  KOHL: "Kolhapur",
  IDR: "Indore",
  INDORE: "Indore",
  MANG: "Mangalore",
  NAG: "Nagpur",
};
const CODE_OF: Record<string, string> = { INDORE: "IDR" };

/** "PUN" → "Pune (PUN)"; an unknown code or name is shown as typed. */
export function cityLabel(code: string): string {
  if (!code) return "Unknown";
  const name = CITY[code];
  return name ? `${name} (${CODE_OF[code] ?? code})` : code;
}
const shortCity = (code: string) => CITY[code] ?? code.charAt(0) + code.slice(1).toLowerCase();

/**
 * The City / Sector a booking counts under: the end of the trip that isn't Bangalore; a stay (or same
 * from and to) under its own city; a trip between two other cities as "Kolhapur - Pune (Inter-City)".
 */
export function sectorOf(r: Pick<MmtRow, "from" | "to">): string {
  const { from, to } = r;
  if (!from && !to) return "Unknown";
  if (!to || from === to) return cityLabel(from);
  if (!from) return cityLabel(to);
  if (from === "BLR") return cityLabel(to);
  if (to === "BLR") return cityLabel(from);
  return `${shortCity(from)} - ${shortCity(to)} (Inter-City)`;
}

/**
 * Whether a City / Sector belongs in the City filter (user 2026-12-21: only active cities). A city counts
 * when an active hub is in it; an inter-city sector when both its cities do. `same` compares city names.
 */
export function isActiveSector(sector: string, active: string[], same: (a: string, b: string) => boolean): boolean {
  const names = sector.replace(/\s*\(Inter-City\)$/, "").split(" - ").map((x) => x.replace(/\s*\([^)]*\)$/, "").trim());
  return names.every((n) => active.some((c) => same(c, n)));
}

/** Payment method filter on the report (user, 2026-12-21). */
export const PAY_FILTERS: [PayKind, string][] = [
  ["wallet", "MMT Wallet"],
  ["card", "Card"],
  ["other", "Other"],
];
export const isKind = (v: string): v is MmtKind => KINDS.some(([k]) => k === v);
export const isPay = (v: string): v is PayKind => PAY_FILTERS.some(([k]) => k === v);

/**
 * Bookings dated from..to (inclusive, YYYY-MM-DD), optionally for one booking-desk person, one traveller role,
 * one mode of transport (expense type), one payment method and one City / Sector (as sectorOf names it).
 */
export function filterMmt(rows: MmtRow[], from: string, to: string, by = "", role = "", mode = "", pay = "", city = ""): MmtRow[] {
  return rows.filter(
    (r) =>
      r.date >= from &&
      r.date <= to &&
      (!by || r.by === by) &&
      (!role || r.roles.includes(role)) &&
      (!mode || kindOf(r) === mode) &&
      (!pay || payOf(r.paid) === pay) &&
      (!city || sectorOf(r) === city),
  );
}

export const sumOf = (rows: MmtRow[]) => rows.reduce((s, r) => s + r.amount, 0);

/** Days between two YYYY-MM-DD dates, both counted. */
export function daysIn(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5) + 1;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The equal-length window just before from..to. */
export function priorWindow(from: string, to: string): { from: string; to: string } {
  const n = daysIn(from, to);
  return { from: addDays(from, -n), to: addDays(from, -1) };
}

export interface SectorLine {
  sector: string;
  byKind: Record<MmtKind, number>;
  byPay: Record<PayKind, number>;
  total: number;
  entries: number;
}

const zeroKinds = (): Record<MmtKind, number> => ({ flight: 0, cab: 0, stay: 0, airbnb: 0, baggage: 0 });
const zeroPay = (): Record<PayKind, number> => ({ wallet: 0, card: 0, other: 0 });

function lineOf(sector: string, rows: MmtRow[]): SectorLine {
  const line: SectorLine = { sector, byKind: zeroKinds(), byPay: zeroPay(), total: 0, entries: rows.length };
  for (const r of rows) {
    line.byKind[kindOf(r)] += r.amount;
    line.byPay[payOf(r.paid)] += r.amount;
    line.total += r.amount;
  }
  return line;
}

/** The City / Sector table: one line per sector (highest spend first) and the TOTAL line. */
export function sectorTable(rows: MmtRow[]): { lines: SectorLine[]; total: SectorLine } {
  const groups = new Map<string, MmtRow[]>();
  for (const r of rows) {
    const k = sectorOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const lines = [...groups.entries()]
    .map(([k, g]) => lineOf(k, g))
    .sort((a, b) => b.total - a.total || b.entries - a.entries || a.sector.localeCompare(b.sector));
  return { lines, total: lineOf("TOTAL", rows) };
}
