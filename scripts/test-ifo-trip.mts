import assert from "node:assert/strict";
import { photoKeys, photosDone, stepsOf, ifoTurns, hoursText, cleanCounts, flightMinutes, kmBetween, mismatches, nextStep, totalOf, whereNow, airportOf, type IfoTrip } from "../src/lib/ifo-trip";

// Counts: blanks and zeros dropped, bad numbers refused.
assert.deepEqual(cleanCounts((k) => ({ rigs: "4", sd_cards: "0", bags: " 2 " } as Record<string, string>)[k]), { rigs: 4, bags: 2 });
assert.throws(() => cleanCounts((k) => (k === "rigs" ? "1.5" : "")));
assert.throws(() => cleanCounts((k) => (k === "rigs" ? "-1" : "")));

const base: IfoTrip = {
  trip_id: "t", ifo_id: "p", ifo_name: "A", from_city: "Pune", to_city: "Bangalore", travel_date: "2026-12-19", travel_time: "07:30",
  items: { rigs: 4, sd_cards: 8 }, mode: "flight", photos: {}, return_of: "", receipt: "", receipt_name: "", receipt_at: "", more_receipts: [], checkins: {}, received: {},
  received_at: "", received_by: "", received_note: "", result: "", created_at: "", created_by: "", cancel_at: "", cancel_by: "",
};
const ci = { at: "x", lat: 0, lng: 0, photo: "" };
assert.equal(totalOf(base.items), 12);
// Item photos first (one per item type on the trip; "other" photos optional), then the receipt.
const ph = { url: "u", name: "n", at: "x" };
assert.deepEqual(photoKeys(base), ["rigs", "sd_cards"]);
assert.equal(nextStep(base), "photos");
assert.equal(nextStep({ ...base, photos: { rigs: ph, other_1: ph } }), "photos");
assert.equal(nextStep({ ...base, photos: { rigs: ph, sd_cards: ph } }), "receipt");
assert.equal(photosDone({ ...base, receipt: "r" }), true); // older trips: receipt already in, no photos
// By cab: no airport / landed steps.
const cab: IfoTrip = { ...base, mode: "cab" };
assert.deepEqual(stepsOf(cab), ["photos", "receipt", "left_hub", "arrived"]);
assert.equal(nextStep({ ...cab, receipt: "r", checkins: { left_hub: ci } }), "arrived");
assert.equal(nextStep({ ...cab, receipt: "r", checkins: { left_hub: ci, arrived: ci } }), "");
assert.equal(nextStep({ ...base, receipt: "r" }), "left_hub");
assert.equal(nextStep({ ...base, receipt: "r", checkins: { left_hub: ci, airport: ci } }), "landed");
assert.equal(nextStep({ ...base, receipt: "r", checkins: { left_hub: ci, airport: ci, landed: ci, arrived: ci } }), "");
assert.equal(nextStep({ ...base, cancel_at: "x" }), "");
assert.equal(whereNow({ ...base, receipt: "r", checkins: { left_hub: ci, airport: ci } }).text, "At airport (Pune)");
assert.deepEqual(mismatches(base.items, { rigs: 4, sd_cards: 7 }), [["sd_cards", 8, 7]]);
assert.deepEqual(mismatches(base.items, { rigs: 4, sd_cards: 8 }), []);

// Pune → Bangalore is ~735 km: about 1 h 30 min gate to gate.
const km = kmBetween(airportOf("Pune")!.pos, airportOf("bangalore")!.pos);
assert.ok(km > 700 && km < 780, String(km));
assert.ok(flightMinutes(km) > 80 && flightMinutes(km) < 100);
// Who to send next: never-travelled first, then longest wait; on a trip / assigned at the bottom; cancelled ignored.
{
  const now = Date.parse("2026-12-19T12:00:00+05:30");
  const ifos = [
    { person_id: "a", name: "Asha" }, { person_id: "b", name: "Bala" }, { person_id: "c", name: "Chetan" },
    { person_id: "d", name: "Divya" }, { person_id: "e", name: "Esha" },
  ];
  const trips: IfoTrip[] = [
    // Asha: finished trip, reached at 10:00 on the 15th.
    { ...base, trip_id: "1", ifo_id: "a", travel_date: "2026-12-15", travel_time: "07:00", checkins: { left_hub: { ...ci, at: "2026-12-15T07:05:00+05:30" }, arrived: { ...ci, at: "2026-12-15T10:00:00+05:30" } } },
    // Bala: past trip with no check-ins (counts from leave time), 18th 08:00; plus a cancelled newer one.
    { ...base, trip_id: "2", ifo_id: "b", travel_date: "2026-12-18", travel_time: "08:00" },
    { ...base, trip_id: "3", ifo_id: "b", travel_date: "2026-12-19", travel_time: "06:00", cancel_at: "x" },
    // Chetan: on a trip now.
    { ...base, trip_id: "4", ifo_id: "c", travel_date: "2026-12-19", travel_time: "06:00", checkins: { left_hub: { ...ci, at: "2026-12-19T06:10:00+05:30" } } },
    // Divya: only a future trip.
    { ...base, trip_id: "5", ifo_id: "d", travel_date: "2026-12-21", travel_time: "09:00" },
  ];
  const r = ifoTurns(ifos, trips, now);
  assert.deepEqual(r.map((x) => x.name), ["Esha", "Asha", "Bala", "Divya", "Chetan"]);
  const asha = r.find((x) => x.ifo_id === "a")!;
  assert.equal(asha.hours, 98);
  assert.equal(asha.trips, 1);
  assert.equal(asha.monthTrips, 1);
  const bala = r.find((x) => x.ifo_id === "b")!;
  assert.equal(bala.trips, 1);
  assert.equal(bala.hours, 28);
  assert.equal(r.find((x) => x.ifo_id === "c")!.now, "on_trip");
  const divya = r.find((x) => x.ifo_id === "d")!;
  assert.equal(divya.now, "assigned");
  assert.equal(divya.trips, 0);
  assert.equal(divya.last, "");
  assert.equal(r.find((x) => x.ifo_id === "e")!.hours, undefined);
  assert.equal(hoursText(98), "98h 00m 00s");
  assert.equal(hoursText(30), "30h 00m 00s");
  assert.equal(hoursText(5), "5h 00m 00s");
}
console.log("ifo-trip: checks passed");

// Edits keep the return in sequence and stop when proof has been recorded.
{
  const { canEditTrip, tripEditError, planKey } = await import("../src/lib/ifo-trip");
  const back = { ...base, trip_id: "b", return_of: base.trip_id, from_city: base.to_city, to_city: base.from_city, travel_time: "11:45" };
  assert.ok(canEditTrip(base));
  for (const lock of [{ cancel_at: "x" }, { result: "short" }, { receipt: "x" }, { photos: { rigs: ph } }, { checkins: { left_hub: ci } }])
    assert.equal(canEditTrip({ ...base, ...lock } as IfoTrip), false);
  assert.equal(tripEditError(base, { ...base, travel_time: "10:30" }, back), "");
  assert.ok(tripEditError(base, { ...base, travel_time: back.travel_time }, back));
  assert.ok(tripEditError(back, { ...back, ifo_id: "other" }, base));
  assert.ok(tripEditError(back, back, cab));
  assert.equal(tripEditError(back, back, { ...base, checkins: { arrived: ci } }), "");
  assert.notEqual(planKey(base), planKey({ ...base, items: { rigs: 3 } }));
  assert.equal(planKey(base), planKey({ ...base, items: { sd_cards: 8, rigs: 4 } }));
  console.log("Trip edit rules passed");
}
