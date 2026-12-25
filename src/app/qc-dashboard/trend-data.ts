import type { QcCheck } from "@/lib/qc-sheet";

const dayMs = 86_400_000;
const dateLabel = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
});
const monthLabel = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  month: "short",
  year: "2-digit",
});

/** Use the check day for date ranges and the local entry time for one day. */
export function trendData(rows: QcCheck[]) {
  let start = Infinity,
    end = -Infinity;
  const days = rows.map((row) => {
    const day = Date.parse(`${row[0]}T00:00:00Z`) / dayMs;
    if (Number.isFinite(day)) {
      start = Math.min(start, day);
      end = Math.max(end, day);
    }
    return day;
  });
  const hourly = start === end;
  const monthly = end - start > 62;
  const unit = hourly ? "Hourly · IST" : monthly ? "Monthly" : "Daily";
  const groups = new Map<number, { pass: number; fail: number }>();
  let missing = 0;
  rows.forEach((row, index) => {
    let key = days[index];
    if (hourly) {
      const time = /T([01]\d|2[0-3]):[0-5]\d/.exec(row[8]);
      key = time && row[8].startsWith(row[0]) ? Number(time[1]) : NaN;
    } else if (monthly) {
      const date = new Date(key * dayMs);
      key = date.getUTCFullYear() * 12 + date.getUTCMonth();
    }
    if (!Number.isFinite(key)) {
      missing++;
      return;
    }
    const point = groups.get(key) ?? { pass: 0, fail: 0 };
    if (row[4] === "Pass") point.pass++;
    if (row[4] === "Fail") point.fail++;
    groups.set(key, point);
  });
  const keys = [...groups.keys()].sort((a, b) => a - b);
  const points = [];
  if (keys.length) {
    const first = keys[0],
      last = keys[keys.length - 1];
    // Bound an all-time plot even if a sheet date was entered in the wrong century.
    const stride = Math.max(1, Math.ceil((last - first + 1) / 120));
    for (let key = first; key <= last; key += stride) {
      const label = (k: number) =>
        hourly
          ? `${String(k).padStart(2, "0")}:00`
          : monthly
            ? monthLabel.format(Date.UTC(Math.floor(k / 12), k % 12, 1))
            : dateLabel.format(k * dayMs);
      let pass = 0,
        fail = 0;
      for (let i = key; i < key + stride; i++) {
        const group = groups.get(i);
        if (group) {
          pass += group.pass;
          fail += group.fail;
        }
      }
      points.push({
        label:
          stride > 1
            ? `${label(key)}–${label(Math.min(last, key + stride - 1))}`
            : label(key),
        pass,
        fail,
      });
    }
  }
  return { points, unit, missing };
}
