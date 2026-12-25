import assert from "node:assert/strict";
import { duplicateVisit, businessNote, siteOf } from "../src/lib/qc-tracker";
import type { QcBooking } from "../src/lib/schema";

const visit = {
  booking_id: "one", fo_id: "fo", hub: "hub", note: `${businessNote("Store")} · Site: East`,
  report_at: "2099-01-01T23:00:00+05:30", business_at: "2099-01-02T01:00:00+05:30",
} as QcBooking;
assert.equal(siteOf(visit), "East");
assert.equal(duplicateVisit([visit], visit), true);
assert.equal(duplicateVisit([visit], visit, "one"), false);
assert.equal(duplicateVisit([visit], { ...visit, note: "Business: store · Site: EAST", report_at: "2099-01-02T00:01:00+05:30" }), true);
for (const change of [{note:"Business: Store · Site: West"}, {note:"Business: Cafe"}, {hub:"other"}, {business_at:"2099-01-03T01:00:00+05:30"}]) {
  assert.equal(duplicateVisit([visit], {...visit,...change}), false);
}
assert.equal(duplicateVisit([{...visit,cancel_at:visit.report_at}], visit), false);
console.log("QC multiple visits: passed");
