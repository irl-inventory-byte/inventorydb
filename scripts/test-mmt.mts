/**
 * Travel Desk dashboard counts (lib/mmt.ts). Offline checks on sample rows; with GOOGLE_SERVICE_ACCOUNT_EMAIL
 * set it also reads the live MMT Bookings tab and prints month totals to compare with the sheet's summary tab.
 *   npx tsx scripts/test-mmt.mts
 */
import assert from "node:assert/strict";
import { filterMmt, kindOf, parseMmt, payOf, priorWindow, sectorOf, sectorTable, sumOf } from "../src/lib/mmt";

const sample = parseMmt([
  ["SL NO", "Date", "Booking Done By", "From", "To", "Travel / Stay ", "Flight / Cab", "", "Amount", "Sent Through", "IFO"],
  ["1", "12/17/2026", "Ashok ", "PUN", "BLR", "Travel", "Flight ", "", "18,062", "MMT Wallet", "vijay"],
  ["2", "12/17/2026", "Akshay", "KOHL", "PUN", "Travel", "Cab", "", "7923", "ICIC  CREDIT CARD", "c"],
  ["3", "12/17/2026", "Prajwal", "BHO", "BHO", "Stay", "Hotel", "", "11,265", "Sourav", "s"],
  ["4", "12/17/2026", "Akshay", "Indore", "BLR", "Travel", "Flight", "", "100", "MMT Wallet", "m"],
  ["5", "12/16/2026", "Akshay", "BLR", "Hospet ", "Travel", "Cab", "", "500", "MMT Wallet", "r"],
  ["", "", "", "", "", "", "", "", "", "", ""],
  ["7", "not a date", "x", "BLR", "PUN", "Travel", "Flight", "", "5", "MMT Wallet", "x"],
]);
assert.equal(sample.length, 5);
assert.equal(sectorOf(sample[0]), "Pune (PUN)");
assert.equal(sectorOf(sample[1]), "Kolhapur - Pune (Inter-City)");
assert.equal(sectorOf(sample[2]), "Bhopal (BHO)");
assert.equal(sectorOf(sample[3]), "Indore (IDR)");
assert.equal(sectorOf(sample[4]), "HOSPET");
assert.deepEqual(sample.map(kindOf), ["flight", "cab", "stay", "flight", "cab"]);
assert.deepEqual(sample.map((r) => payOf(r.paid)), ["wallet", "card", "other", "wallet", "wallet"]);
const day = filterMmt(sample, "2026-12-17", "2026-12-17");
assert.equal(sumOf(day), 18062 + 7923 + 11265 + 100);
assert.deepEqual(priorWindow("2026-12-17", "2026-12-17"), { from: "2026-12-16", to: "2026-12-16" });
assert.deepEqual(priorWindow("2026-12-11", "2026-12-17"), { from: "2026-12-04", to: "2026-12-10" });
const t = sectorTable(day);
assert.equal(t.total.total, sumOf(day));
assert.equal(t.lines.reduce((s, l) => s + l.total, 0), t.total.total);
assert.equal(t.total.byPay.wallet + t.total.byPay.card + t.total.byPay.other, t.total.total);
assert.equal(filterMmt(sample, "2026-12-16", "2026-12-17", "Akshay").length, 3);
// Mode of transport and payment method filters (user 2026-12-21).
assert.ok(filterMmt(sample, "2000-01-01", "2100-01-01", "", "", "", "", "Pune (PUN)").every((r) => sectorOf(r) === "Pune (PUN)"));
assert.ok(filterMmt(sample, "2000-01-01", "2100-01-01", "", "", "", "", "Pune (PUN)").length > 0);
assert.deepEqual(filterMmt(day, "2026-12-17", "2026-12-17", "", "", "cab").map(kindOf), day.filter((r) => kindOf(r) === "cab").map(kindOf));
assert.ok(filterMmt(day, "2026-12-17", "2026-12-17", "", "", "", "wallet").every((r) => payOf(r.paid) === "wallet"));
assert.equal(
  filterMmt(sample, "2000-01-01", "2100-01-01", "", "", "flight", "wallet").length,
  sample.filter((r) => kindOf(r) === "flight" && payOf(r.paid) === "wallet").length,
);

// Role filter: names matched to Manage people; a role in brackets wins; unknown or mixed-role names add nothing.
{
  const { travellerRoles, withRoles, rolesIn } = await import("../src/lib/mmt");
  const ppl = [
    { name: "A Lokesh Reddy", role: "ifo" }, { name: "Chandu", role: "ifo" }, { name: "Sathish Kumar", role: "fo" },
    { name: "Ravindra", role: "fo" }, { name: "Naveen Kumar", role: "ic" }, { name: "Hemanth MM", role: "im" },
    { name: "Hemanth Kumar", role: "ifo" }, { name: "Old Im", role: "im", active: "false" },
  ];
  assert.deepEqual(travellerRoles("Lokesh reddy", ppl), ["ifo"]);
  assert.deepEqual(travellerRoles("Chandu , sathish", ppl).sort(), ["fo", "ifo"]);
  assert.deepEqual(travellerRoles("Ravindra (IM)", ppl), ["im"]);
  assert.deepEqual(travellerRoles("Naveen Kumar(IC)", ppl), ["ic"]);
  assert.deepEqual(travellerRoles("Hemanth", ppl), []); // IM and IFO both match: unknown
  assert.deepEqual(travellerRoles("Hemanth MM", ppl), ["im"]);
  assert.deepEqual(travellerRoles("Old Im", ppl), []); // inactive
  assert.deepEqual(travellerRoles("Nobody", ppl), []);
  assert.deepEqual(rolesIn("IM, IC"), ["im", "ic"]);
  const withSheetRole = parseMmt([["SL", "Date", "Booking Done By", "From", "To", "Travel / Stay", "Flight / Cab", "x", "Amount", "Sent", "IFO", "Role"],
    ["1", "12/17/2026", "A", "BLR", "PUN", "Travel", "Flight", "", "100", "Card", "Chandu", "IC"],
    ["2", "12/17/2026", "A", "BLR", "PUN", "Travel", "Flight", "", "200", "Card", "Chandu", ""]]);
  const r = withRoles(withSheetRole, ppl);
  assert.deepEqual(r.map((x) => x.roles), [["ic"], ["ifo"]]); // sheet role wins; blank falls back to the name
  assert.equal(filterMmt(r, "2026-12-17", "2026-12-17", "", "ifo").length, 1);
  assert.deepEqual(withSheetRole[1].roles, []); // input rows untouched
}
console.log("mmt: offline checks passed");

if (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL) {
  const { readMmtSheet } = await import("../src/lib/mmt-sheet");
  const sheet = await readMmtSheet();
  if (sheet.error) throw new Error(sheet.error);
  const months = new Map<string, number>();
  for (const r of sheet.rows) months.set(r.date.slice(0, 7), (months.get(r.date.slice(0, 7)) ?? 0) + r.amount);
  console.log(`live: ${sheet.rows.length} bookings`, Object.fromEntries(months));
  const d17 = filterMmt(sheet.rows, "2026-12-17", "2026-12-17");
  console.log("17 Dec:", d17.length, "trips", sumOf(d17));
}

// City filter: only cities with an active hub (user 2026-12-21).
{
  const { isActiveSector } = await import("../src/lib/mmt");
  const { sameCity } = await import("../src/lib/booking-sheet");
  const active = ["Bangalore", "Pune", "Bhopal"];
  if (!isActiveSector("Pune (PUN)", active, sameCity)) throw new Error("Pune should be active");
  if (isActiveSector("Guntur", active, sameCity)) throw new Error("Guntur should not be active");
  if (!isActiveSector("Pune - Bhopal (Inter-City)", active, sameCity)) throw new Error("inter-city both active");
  if (isActiveSector("Pune - Guntur (Inter-City)", active, sameCity)) throw new Error("inter-city one inactive");
  if (isActiveSector("Unknown", active, sameCity)) throw new Error("Unknown is not a city");
  console.log("city filter: ok");
}
