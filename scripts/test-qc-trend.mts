import assert from "node:assert/strict";
import { trendData } from "../src/app/qc-dashboard/trend-data";
import type { QcCheck } from "../src/lib/qc-sheet";
const check = (day: string, hour: string, result = "Pass"): QcCheck => [
  day,
  "Sample",
  "Bangalore",
  "IC-1",
  result,
  false,
  "",
  "",
  hour ? `${day}T${hour}:00` : "",
];
const today = "2026-12-25";
const daily = trendData([
  check(today, "10", "Fail"),
  check(today, "08"),
  check(today, "08"),
  check(today, ""),
]);
assert.equal(daily.missing, 1);
assert.deepEqual(
  daily.points.map((p) => [p.label, p.pass, p.fail]),
  [
    ["08:00", 2, 0],
    ["09:00", 0, 0],
    ["10:00", 0, 1],
  ],
);
const range = trendData([check("2026-12-23", ""), check(today, "10")]);
assert.equal(range.points.length, 3);
assert.equal(range.points[1].pass, 0);
assert.equal(
  trendData([check("2026-08-01", "12"), check(today, "10")]).points.length,
  5,
);
assert.equal(trendData([]).points.length, 0);
console.log(
  "QC trend: hourly, missing time, day gaps, month and empty results passed",
);
