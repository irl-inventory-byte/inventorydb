import { hasOfficer, type Handoff } from "./model";
export type ReceiptRow = Handoff & {
  receipt?: "received" | "pending" | "review";
  receivedAt?: string | null;
  receivedBy?: string | null;
};
const routes = {
  "im-qc": "IM → QC",
  "qc-im": "QC → IM",
  "qc-hw": "QC → Hardware",
  "hw-qc": "Hardware → QC",
};
const labels = {
  "im-qc": "QC PENDING",
  "qc-im": "QC CHECKOUT",
  "qc-hw": "QC FAIL",
  "hw-qc": "RTD RIG",
};
const clock = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
export function time(ms: number) {
  return clock.format(ms);
}
export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000)),
    m = Math.floor(s / 60),
    h = Math.floor(m / 60);
  return (
    (h ? `${h}h ` : "") +
    (m ? `${String(m % 60).padStart(h ? 2 : 1, "0")}m ` : "") +
    `${String(s % 60).padStart(m ? 2 : 1, "0")}s`
  );
}
// Table, CSV and the IC timeline all use the same receipt decision.
export function receiptDetails(r: ReceiptRow, now: number) {
  const at = Date.parse(r.receivedAt || "");
  const review =
    r.receipt === "review" ||
    (r.receipt === "received" && (!Number.isFinite(at) || at < r.at));
  const received = !review && r.receipt === "received";
  const late = !received && !review && now - r.at > 7200000;
  const rank = review ? 1 : received ? 3 : late ? 0 : 2;
  return {
    ...r,
    sender: hasOfficer(r) ? r.sentBy || "QC" : r.name,
    officer: hasOfficer(r) ? r.name : "",
    route: routes[r.cycle],
    label: labels[r.cycle],
    rank,
    status: ["Over 2 hours", "Check history", "Awaiting", "Received"][rank],
    end: received ? at : null,
  };
}
export function tracking(
  rows: ReceiptRow[],
  now: number,
  route: string,
  search: string,
) {
  const q = search.trim().toLowerCase();
  const list = rows
    .filter(
      (r) =>
        (!route || routes[r.cycle] === route) &&
        `IC-${r.ic} ${r.name} ${r.recipient} ${r.receivedBy || ""} ${r.city} ${labels[r.cycle]} ${r.sentBy || ""}`
          .toLowerCase()
          .includes(q),
    )
    .map((r) => receiptDetails(r, now))
    .sort(
      (a, b) => a.rank - b.rank || (a.rank === 3 ? b.at - a.at : a.at - b.at),
    );
  return [
    list,
    list.filter((r) => r.rank === 0 || r.rank === 2),
    list.filter((r) => r.rank === 0),
    list.filter((r) => r.rank === 3),
    list.filter((r) => r.rank === 1),
  ];
}
export const routeNames = Object.values(routes);
export function csvCell(s: string) {
  return (
    '"' + (/^\s*[=+@-]/.test(s) ? "'" : "") + s.replaceAll('"', '""') + '"'
  );
}
