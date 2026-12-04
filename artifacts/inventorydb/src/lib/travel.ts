import type { Role } from "./schema";

/**
 * TRAVEL DESK: bookings for IFO trips and stays, the kit they carry, and travel spend by where it was paid
 * from. Open to admins and the internal team, plus the travel-desk logins below whatever their role.
 */
export const TRAVEL_ROLES: Role[] = ["admin", "internal"];

/** The people who make bookings. They always get the Travel Desk, and are the "Booking done by" choices. */
export const TRAVEL_DESK_EMAILS = [
  "ahonnappakudarikotagi@ailabs.instawork.com",
  "as@ailabs.instawork.com",
  "mjoshi@ailabs.instawork.com",
  "vd@ailabs.instawork.com",
];

export function canUseTravelDesk(user: { role: Role; email?: string | null }): boolean {
  return TRAVEL_ROLES.includes(user.role) || TRAVEL_DESK_EMAILS.includes(String(user.email ?? "").trim().toLowerCase());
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
