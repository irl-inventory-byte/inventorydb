import type { Role, Status } from "./schema";

export const STATUS_LABELS: Record<Status, string> = {
  in_stock: "In stock",
  pending: "Pending receipt",
  traveling: "Traveling (IFO)",
  with_fo: "With FO",
  with_rig: "With rig team",
  with_internal: "With internal",
  pending_qc: "Sent to QC (not received)",
  with_qc: "With QC team",
  pending_hardware: "Sent to hardware (not received)",
  with_hardware: "With hardware team",
  lost: "Lost",
  damaged: "Broken",
  retired: "Retired",
  rnd: "R&D",
  pending_rsm: "Sent to RSM (not received)",
  with_rsm: "With RSM",
};

export const ROLE_LABELS: Record<Role, string> = {
  admin: "Admin",
  im: "IM",
  ifo: "IFO",
  fo: "FO",
  rig: "Rig team",
  hardware: "Hardware team",
  qc: "QC team",
  internal: "Internal",
  ic: "IC",
  rsm: "RSM (demo rigs)",
  viewer: "Viewer (view only)",
};

export const ITEM_TYPE_LABELS: Record<string, string> = {
  sd_card: "SD card",
  rig: "Rig",
  mobile: "Mobile",
  power_bank: "Power bank",
};

export const QC_LABELS: Record<string, string> = {
  qc_pending: "QC pending",
  pass: "QC passed",
  fail: "QC failed",
  repaired: "QC passed (repaired)",
};

/** A demo rig's QC result as the Demo rigs page and its Excel both show it (a repaired rig reads "RTD"). */
export function demoRigQcLabel(qc: string): string {
  return qc === "repaired" ? "RTD" : (QC_LABELS[qc] ?? qc);
}

/** First value of a search param, which Next may give as string, array or undefined. */
export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";