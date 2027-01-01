import assert from "node:assert/strict";
import { last24Hours, trendData } from "../src/app/qc-dashboard/trend-data";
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
const fullDay = trendData([check(today, "03"), check(today, "11", "Fail"), check(today, "")], true);
assert.equal(fullDay.points.length, 24);
assert.deepEqual(fullDay.points[0], {label:"00:00", pass:0, fail:0});
assert.equal(fullDay.points[3].pass, 1);
assert.equal(fullDay.points[11].fail, 1);
assert.equal(fullDay.points[23].label, "23:00");
assert.equal(fullDay.missing, 1);
assert.equal(trendData([], true).points.length, 24);
assert.equal(trendData([check(today, "23")], true).points[23].pass, 1);
const now = Date.parse("2026-12-25T13:29:30+05:30");
const timed = (stamp: string, result = "Pass", city = "Bangalore"): QcCheck => {
  const row = check(stamp.slice(0, 10), "", result);
  row[2] = city;
  row[8] = stamp;
  return row;
};
const sample = [
  timed("2026-12-24T13:29"), // outside
  timed("2026-12-24T13:30"),
  timed("2026-12-24T14:29"),
  timed("2026-12-24T14:30", "Fail"),
  timed("2026-12-25T00:00", "Fail"),
  timed("2026-12-25T13:29"),
  timed("2026-12-25T13:29", "Fail", "Pune"),
  timed("2026-12-25T13:30"), // future
  timed("2026-12-25T24:00"),
  check(today, ""),
];
const rolling = last24Hours(sample, now, "Bangalore");
assert.equal(rolling.points.length, 24);
assert.equal(rolling.rows.length, 5);
assert.equal(rolling.missing, 2);
assert.equal(rolling.points[0].label, "13:30");
assert.equal(rolling.points[0].pass, 2);
assert.equal(rolling.points[1].fail, 1);
assert.equal(rolling.points[2].pass, 0);
assert.equal(rolling.points[10].fail, 1);
assert.equal(rolling.points[23].pass, 1);
assert.equal(rolling.points[23].fail, 0);
assert.equal(last24Hours(sample, now, "").rows.length, 6);
assert.equal(last24Hours(sample, now + 60_000, "Bangalore").points[0].pass, 1);
assert.equal(last24Hours([], now, "").points.length, 24);
console.log(
  "QC trend: rolling 24h, IST midnight, city, hourly, missing time, day gaps, month and empty results passed",
);
