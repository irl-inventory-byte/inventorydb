import { bookingCityKey } from "@/lib/booking-sheet";
import type { Status } from "@/lib/schema";

// Hubs may share a city. Use known aliases but never fuzzy-match a sender.
export function matchesOrigin(
  imHub: string,
  origin: string,
  hubs: { id: string; city: string }[],
) {
  const assigned = hubs.find((h) => h.id === imHub);
  const selected = hubs.find((h) => h.id === origin);
  if (!assigned || !selected) return false;
  if (imHub === origin) return true;
  const city = bookingCityKey(selected.city);
  return !!city && bookingCityKey(assigned.city) === city;
}

export const routes = {
  "im-qc": ["im", "qc"],
  "qc-im": ["qc", "im"],
  "qc-hw": ["qc", "hardware"],
  "hw-qc": ["hardware", "qc"],
} as const;
export type Cycle = keyof typeof routes;
export function canReviewLabel(role: string, cycle: Cycle) {
  return role === "admin" || routes[cycle].some((team) => team === role);
}
export type Checkout = {
  role: "FO" | "IFO";
  personId: string;
  name: string;
  location: string;
};
export type Officer = { id: string; role: string; name: string; city: string };
export function labelField(value: string) {
  return (
    typeof value === "string" &&
    value.length <= 80 &&
    !!value.trim() &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)
  );
}
// Older QC → IM labels have the QC sender's name, without an officer prefix.
export function hasOfficer(row: Pick<Handoff, "cycle" | "name">) {
  return row.cycle === "qc-im" && /^(FO|IFO) - /.test(row.name);
}
export type Handoff = {
  id: string;
  ic: string;
  cycle: Cycle;
  name: string;
  city: string;
  remark: string;
  at: number;
  copies: number;
  recipient: string;
  sentBy?: string | null;
  isValid?: boolean | null;
};
export type Staff = { id: string; name: string; role: string; hub: string };
export type RequestData = {
  cycle: Cycle;
  ids: string[];
  sender: string;
  recipient: string;
  remark: string;
  copies: number;
  hub: string;
  checkout?: Checkout;
};
export function validRigNumbers(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= 300 &&
    ids.every((x) => typeof x === "string" && /^[0-9]{1,8}$/.test(x)) &&
    new Set(ids).size === ids.length
  );
}
export type RigSticker = {
  ic: string;
  city: string;
  state: Status;
  status: string;
  badge: "QC PASSED" | "RTD RIG" | "QC FAIL" | "QC PENDING";
  colorCycle: Cycle;
};
export function valid(d: RequestData) {
  return (
    d &&
    typeof d.cycle === "string" &&
    Object.hasOwn(routes, d.cycle) &&
    validRigNumbers(d.ids) &&
    [d.sender, d.recipient, d.hub, d.remark].every(
      (v) =>
        typeof v === "string" && v.length <= 150 && !/[\u0000-\u001f]/.test(v),
    ) &&
    (d.cycle !== "qc-hw" || !!d.remark.trim()) &&
    (d.cycle === "qc-im"
      ? !!d.checkout &&
        (d.checkout.role === "FO" || d.checkout.role === "IFO") &&
        typeof d.checkout.personId === "string" &&
        !!d.checkout.personId && d.checkout.personId.length <= 150 &&
        labelField(d.checkout.name) &&
        labelField(d.checkout.location)
      : d.checkout === undefined) &&
    Number.isInteger(d.copies) &&
    d.copies >= 1 &&
    d.copies <= 10
  );
}
