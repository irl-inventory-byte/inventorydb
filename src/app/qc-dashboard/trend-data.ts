import type { QcCheck } from "@/lib/qc-sheet";
import { istDay } from "@/lib/time";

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

const minute = 60_000;
const hour = 60 * minute;
const istClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const istStamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", day: "numeric", month: "short",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** The sheet records local minutes, so include the current minute and the
 * 1,439 before it. The chart and dashboard counts use exactly the same rows. */
export function last24Hours(checks: QcCheck[], now: number, city: string) {
  const end = (Math.floor(now / minute) + 1) * minute;
  const start = end - dayMs;
  const firstDay = istDay(start);
  const lastDay = istDay(end - minute);
  const points = Array.from({ length: 24 }, (_, i) => {
    const at = start + i * hour;
    return {
      label: istClock.format(at),
      detail: `${istStamp.format(at)}–${istClock.format(at + hour - minute)}`,
      pass: 0,
      fail: 0,
    };
  });
  const rows: QcCheck[] = [];
  let missing = 0;
  for (const row of checks) {
    if ((city && row[2] !== city) || row[0] < firstDay || row[0] > lastDay) continue;
    const time = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:\+05:30)?$/.exec(row[8]);
    if (!time || time[1] !== row[0]) {
      missing++;
      continue;
    }
    const at = Date.parse(`${row[8].slice(0, 16)}:00+05:30`);
    if (!(at >= start && at < end)) continue;
    rows.push(row);
    const point = points[Math.floor((at - start) / hour)];
    if (row[4] === "Pass") point.pass++;
    if (row[4] === "Fail") point.fail++;
  }
  return {
    rows, points, missing,
    unit: `${istStamp.format(start)} – ${istStamp.format(end - minute)} IST`,
  };
}

/** Use the check day for date ranges and the local entry time for one day. */
export function trendData(rows: QcCheck[], fullDay = false) {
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
  const hourly = fullDay || start === end;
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
  if (fullDay || keys.length) {
    const first = fullDay ? 0 : keys[0],
      last = fullDay ? 23 : keys[keys.length - 1];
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
