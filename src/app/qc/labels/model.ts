import { bookingCityKey } from "@/lib/booking-sheet";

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
};
export function valid(d: RequestData) {
  return (
    d &&
    typeof d.cycle === "string" &&
    Object.hasOwn(routes, d.cycle) &&
    Array.isArray(d.ids) &&
    d.ids.length > 0 &&
    d.ids.length <= 300 &&
    d.ids.every((x) => typeof x === "string" && /^[0-9]{1,8}$/.test(x)) &&
    new Set(d.ids).size === d.ids.length &&
    [d.sender, d.recipient, d.hub, d.remark].every(
      (v) =>
        typeof v === "string" && v.length <= 150 && !/[\u0000-\u001f]/.test(v),
    ) &&
    (d.cycle !== "qc-hw" || !!d.remark.trim()) &&
    Number.isInteger(d.copies) &&
    d.copies >= 1 &&
    d.copies <= 10
  );
}
