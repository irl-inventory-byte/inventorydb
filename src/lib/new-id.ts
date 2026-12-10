import { randomUUID } from "node:crypto";

/**
 * A new id for a row a handover / correction plan creates (ctx.newId): `${prefix}-` plus random hex.
 *
 * Event ids ("e") get 16 hex digits (64 bits). With 8 (32 bits), a new event's id would match one of the
 * ~15M events stored at 5 lakh events a day about once in 300 tries, and a 100-card handover would hit one
 * a third of the time; 64 bits make that practically impossible. Event ids are never shown, so their length
 * doesn't matter to anyone. Other ids (batch numbers are printed on receipts) keep 8 digits.
 */
export function newId(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, prefix === "e" ? 16 : 8)}`;
}
