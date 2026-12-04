import type { Role } from "./schema";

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

/** Can open the Travel Desk (editors, plus admins to view). */
export function canUseTravelDesk(user: { role: Role; email?: string | null }): boolean {
  return canEditTravelDesk(user) || TRAVEL_ROLES.includes(user.role);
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
