import type { Role } from "./schema";
import { isIfoReviewer } from "./ifo-access";

/**
 * TRAVEL DESK: bookings for IFO trips and stays, the kit they carry, and travel spend by where it was paid
 * from. The travel-desk logins below add, import and delete; admins can only view.
 */
export const TRAVEL_ROLES: Role[] = ["admin"];

/** The travel desk: the only logins that can change it, and the "Booking done by" choices. */
export const TRAVEL_DESK_EMAILS = [
  "ahonnappakudarikotagi@ailabs.instawork.com",
  "as@ailabs.instawork.com",
  "mjoshi@ailabs.instawork.com",
  "vd@ailabs.instawork.com",
];

/** Can add, import and delete Travel Desk rows. */
export function canEditTravelDesk(user: { email?: string | null }): boolean {
  return TRAVEL_DESK_EMAILS.includes(String(user.email ?? "").trim().toLowerCase());
}

/** Only this login may upload the Travel Desk Excel file; the rest of the team can still add bookings and paste rows. */
export const TRAVEL_IMPORT_EMAIL = "mjoshi@ailabs.instawork.com";

export function canImportTravelSheet(user: { email?: string | null }): boolean {
  return String(user.email ?? "").trim().toLowerCase() === TRAVEL_IMPORT_EMAIL;
}

/** Can open the Travel Desk (editors, plus admins to view). */
export function canUseTravelDesk(user: { role: Role; email?: string | null }): boolean {
  return canEditTravelDesk(user) || TRAVEL_ROLES.includes(user.role) || isIfoReviewer(user);
}

/** Where money for travel is paid from. */
export const PAID_FROM = ["MMT Wallet", "Airbnb", "Sid Credit Card"] as const;
export const TRAVEL_STAY = ["Travel", "Stay"] as const;
export const MODES = ["Flight", "Cab", "Train", "Bus", "Hotel", "Airbnb", "Other"] as const;

/** The kit columns of a booking: [column, label]. Each holds a count. */
export const KIT: [kit: "sd_card" | "rigs" | "power_bank" | "ethernet" | "apple_adapter" | "android", label: string][] = [
  ["sd_card", "SD card"],
  ["rigs", "Rigs"],
  ["power_bank", "Power bank"],
  ["ethernet", "Ethernet"],
  ["apple_adapter", "Apple adapter"],
  ["android", "Android"],
];

export function rupees(v: string | number): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/** Tidy free text from the sheet: trimmed, single spaces. */
export const tidy = (v: string | undefined) => String(v ?? "").replace(/\s+/g, " ").trim();

/** "9/30/2026" (the sheet's month/day/year) → "2026-09-30"; "" when blank or not a date. */
export function sheetDate(v: string): string {
  // An uploaded Excel file gives dates as 2026-10-01T00:00:00+05:30.
  const iso = tidy(v).match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})(T|$)/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const m = tidy(v).match(/^([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})$/);
  if (!m) return "";
  const [, mo, d, y] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return "";
  return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** "10,526" → "10526"; "" when blank or not a number. */
export function sheetAmount(v: string): string {
  const s = tidy(v).replace(/[,₹\s]/g, "");
  return /^[0-9]+(\.[0-9]+)?$/.test(s) ? s : "";
}

/**
 * The Travel Log tab of an uploaded Excel copy of the Travel Desk sheet, as the same tab-separated text
 * a copy-paste from Google Sheets gives (so parseTravelSheet reads both the same way, row numbers included).
 * Picks the tab named "Travel Log", else the first tab with an SL NO / Date / Booking Done By header row.
 */
export function travelLogText(sheets: { name: string; values: string[][] }[]): string | null {
  const hasHeader = (v: string[][]) =>
    v.some((r) => /^sl\.? ?no$/i.test(tidy(r?.[0] ?? "")) && /^date$/i.test(tidy(r?.[1] ?? "")) && /booking/i.test(r?.[2] ?? ""));
  const tab =
    sheets.find((s) => /^travel ?log$/i.test(tidy(s.name)) && hasHeader(s.values)) ?? sheets.find((s) => hasHeader(s.values));
  if (!tab) return null;
  // A time typed on its own (7:40) comes out of Excel as 1899-12-30T07:40:00+05:30: show it as typed.
  const cell = (c: string) =>
    (c ?? "").replace(/[\t\r\n]+/g, " ").replace(/^1899-12-3[01]T0?([0-9]{1,2}):([0-9]{2}):00\+05:30$/, "$1:$2");
  return tab.values.map((r) => (r ?? []).map(cell).join("\t")).join("\n");
}

/** One booking read from a pasted sheet row, without the record-keeping columns. */
export interface SheetBooking {
  row: number; // row number counted from the header row (1 = first row under SL NO)
  booking_date: string;
  booked_by: string;
  from_place: string;
  to_place: string;
  travel_stay: string;
  mode: string;
  amount: string;
  sent_through: string;
  ifo: string;
  baggage_addon: string;
  sd_card: string;
  rigs: string;
  power_bank: string;
  ethernet: string;
  apple_adapter: string;
  android: string;
}

/** Id of an imported booking: its row in the sheet, so a later paste updates the same booking. */
export const sheetBookingId = (row: number) => `tb_sheet_r${row}`;

/**
 * Read bookings from the Travel Desk sheet copied and pasted as text (tab-separated, columns in the order
 * SL NO, Date, Booking Done By, From, To, Travel / Stay, Flight / Cab, Amount, Sent Through, IFO,
 * Baggage addon, SD CARD, RIGS, PowerBank, Ethernet, APPLE ADAPTER, ANDROID). The paste must include the
 * header row (SL NO …): rows are numbered from it, which keeps each booking's id stable between pastes.
 * Empty rows are skipped; anything to the right of ANDROID (side notes) is ignored.
 * Returns null when there is no header row.
 */
export function parseTravelSheet(text: string): SheetBooking[] | null {
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex((raw) => /^sl\.? ?no$/i.test(tidy(raw.split("\t")[0])));
  if (head < 0) return null;
  const out: SheetBooking[] = [];
  lines.slice(head + 1).forEach((raw, i) => {
    const cells = raw.split("\t").slice(1, 17).map(tidy);
    if (!cells.some(Boolean)) return;
    const [date, by, from, to, ts, mode, amount, sent, ifo, bag, sd, rigs, pb, eth, apple, android] = cells;
    out.push({
      row: i + 1,
      booking_date: sheetDate(date),
      booked_by: by,
      from_place: from,
      to_place: to,
      travel_stay: ts,
      mode,
      amount: sheetAmount(amount),
      sent_through: sent,
      ifo,
      baggage_addon: bag,
      sd_card: sd,
      rigs,
      power_bank: pb,
      ethernet: eth,
      apple_adapter: apple,
      android,
    });
  });
  return out;
}

/** Dashboard summary of the Travel Desk for a date range ("" = open end). Blank-date rows count only when no dates are set. */
export interface TravelSummary {
  from: string;
  to: string;
  total: number;
  bookings: number;
  bookingSpend: number;
  expenses: number;
  expenseSpend: number;
  travel: number;
  stays: number;
  noAmount: number;
  noDate: number;
  byPaid: TravelBar[];
  byMode: TravelBar[];
  byIfo: TravelBar[];
  byBooker: TravelBar[];
  byRoute: TravelBar[];
  byMonth: TravelBar[];
  kit: { label: string; count: number }[];
}
export interface TravelBar {
  key: string; // value for the Travel Desk filter ("" when there is none)
  label: string;
  spend: number;
  count: number;
}

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });

export function travelSummary(
  bookings: { booking_date: string; booked_by: string; from_place: string; to_place: string; travel_stay: string; mode: string; amount: string; sent_through: string; ifo: string; sd_card: string; rigs: string; power_bank: string; ethernet: string; apple_adapter: string; android: string }[],
  expenses: { expense_date: string; amount: string; sent_through: string }[],
  personName: Map<string, string>,
  bookerName: (v: string) => string,
  from: string,
  to: string,
): TravelSummary {
  const inRange = (d: string) => (!from || (d !== "" && d >= from)) && (!to || (d !== "" && d <= to));
  const num = (v: string) => (v !== "" && Number.isFinite(Number(v)) ? Number(v) : 0);
  const bs = bookings.filter((b) => inRange(b.booking_date));
  const es = expenses.filter((e) => inRange(e.expense_date));
  const groups = () => new Map<string, TravelBar>();
  const add = (m: Map<string, TravelBar>, id: string, key: string, label: string, amt: number) => {
    const g = m.get(id) ?? { key, label, spend: 0, count: 0 };
    g.spend += amt;
    g.count += 1;
    m.set(id, g);
  };
  const paid = groups(), mode = groups(), ifo = groups(), booker = groups(), route = groups(), month = groups();
  let bookingSpend = 0, travel = 0, stays = 0, noAmount = 0, noDate = 0;
  for (const b of bs) {
    const amt = num(b.amount);
    bookingSpend += amt;
    if (tidy(b.amount) === "") noAmount++;
    if (!b.booking_date) noDate++;
    if (/^stay$/i.test(tidy(b.travel_stay))) stays++;
    else travel++;
    const p = tidy(b.sent_through);
    add(paid, p.toLowerCase() || "-", p, p || "Not given", amt);
    const m = tidy(b.mode);
    add(mode, m.toLowerCase() || "-", "", m || "Not given", amt);
    const il = personName.get(b.ifo) ?? tidy(b.ifo);
    add(ifo, il.toLowerCase() || "-", il.toLowerCase(), il || "Not given", amt);
    const bl = bookerName(b.booked_by);
    add(booker, bl.toLowerCase() || "-", "", bl || "Not given", amt);
    const r = `${tidy(b.from_place)} → ${tidy(b.to_place)}`;
    add(route, r.toLowerCase(), "", r, amt);
    const mo = b.booking_date.slice(0, 7);
    add(month, mo || "~", "", mo ? MONTH.format(new Date(`${mo}-01T00:00:00Z`)) : "No date", amt);
  }
  let expenseSpend = 0;
  for (const e of es) {
    const amt = num(e.amount);
    expenseSpend += amt;
    const p = tidy(e.sent_through);
    const g = paid.get(p.toLowerCase() || "-") ?? { key: p, label: p || "Not given", spend: 0, count: 0 };
    g.spend += amt;
    paid.set(p.toLowerCase() || "-", g);
  }
  const bySpend = (m: Map<string, TravelBar>, top = Infinity) =>
    [...m.values()].sort((a, b) => b.spend - a.spend || b.count - a.count).slice(0, top);
  return {
    from,
    to,
    total: bookingSpend + expenseSpend,
    bookings: bs.length,
    bookingSpend,
    expenses: es.length,
    expenseSpend,
    travel,
    stays,
    noAmount,
    noDate,
    byPaid: bySpend(paid),
    byMode: bySpend(mode),
    byIfo: bySpend(ifo, 15),
    byBooker: bySpend(booker),
    byRoute: [...route.values()].sort((a, b) => b.count - a.count || b.spend - a.spend).slice(0, 10),
    byMonth: [...month.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, g]) => g),
    kit: KIT.map(([k, label]) => ({ label, count: bs.reduce((a, b) => a + num(b[k]), 0) })),
  };
}
