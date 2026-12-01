// Every timestamp in the sheet is India Standard Time (UTC+05:30), written as
// 2026-09-25T19:14:54+05:30. The offset keeps it unambiguous, so Date.parse still gives the right instant.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The current time (or the given instant) as an IST timestamp. */
export function istTimestamp(d: Date = new Date()): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 19) + "+05:30";
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// Dashboards turn ~350K event times into India days several times per render. Building a Date and calling
// toISOString for each one was the single biggest cost, so the day text is worked out once per day number
// and reused, and parsed timestamps are remembered (event rows are shared, so the same strings repeat).
const dayText = new Map<number, string>();
const parsedTimes = new Map<string, number>();
const MAX_PARSED = 1_500_000; // safety cap; the map is simply emptied when it gets this big

/** Date.parse, remembered per string. NaN for text that is not a date. */
export function timeOf(value: string): number {
  let t = parsedTimes.get(value);
  if (t === undefined) {
    t = Date.parse(value);
    if (parsedTimes.size >= MAX_PARSED) parsedTimes.clear();
    parsedTimes.set(value, t);
  }
  return t;
}

/** The IST calendar date, YYYY-MM-DD, of an instant given in milliseconds. Fast: no Date per call. */
export function istDay(ms: number): string {
  const n = Math.floor((ms + IST_OFFSET_MS) / DAY_MS);
  let s = dayText.get(n);
  if (s === undefined) {
    s = new Date(n * DAY_MS).toISOString().slice(0, 10);
    dayText.set(n, s);
  }
  return s;
}

/** The IST hour of day (0–23) of an instant given in milliseconds. */
export function istHourOf(ms: number): number {
  const inDay = (((ms + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  return Math.floor(inDay / HOUR_MS);
}

/** The IST calendar date, YYYY-MM-DD, of an instant. Used to group activity by day. */
export function istDate(d: Date): string {
  return istDay(d.getTime());
}

/** Rewrites an old UTC ("...Z") timestamp as IST. Anything else is returned unchanged. */
export function toIst(value: string): string {
  if (!value.endsWith("Z")) return value;
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : istTimestamp(new Date(t));
}

/** The IST hour of day (0–23) of an instant. Used to group activity by hour regardless of date. */
export function istHour(d: Date): number {
  return istHourOf(d.getTime());
}

// Built once: creating a formatter on every call (toLocaleString) was a large share of dashboard CPU time.
const IST_DATE_TIME = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

/** A stored timestamp as a readable IST date and time for the screen, whatever format it was saved in. */
export function formatIst(value: string): string {
  const t = Date.parse(value);
  if (Number.isNaN(t)) return value || "—";
  return IST_DATE_TIME.format(new Date(t));
}
// The parsed time is also kept on the row itself (under symbols, so it never shows up in the row's
// fields, in JSON or in Object.keys). Event rows are shared and read by many passes per page, so this
// turns ~350K text-keyed lookups per pass into a plain property read. The kept text is compared each
// time, so a row whose occurred_at changes is parsed again.
const TIME = Symbol("time");
const TIME_SRC = Symbol("timeSrc");
type Timed = { occurred_at: string; [TIME]?: number; [TIME_SRC]?: string };

/** Date.parse of a row's occurred_at, remembered on the row. NaN for text that is not a date. */
export function eventTime(row: { occurred_at: string }): number {
  const r = row as Timed;
  if (r[TIME_SRC] === r.occurred_at && r[TIME] !== undefined) return r[TIME];
  const t = timeOf(r.occurred_at);
  r[TIME] = t;
  r[TIME_SRC] = r.occurred_at;
  return t;
}
