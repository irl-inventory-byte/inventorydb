/**
 * HH:MM:SS duration helpers, for summing "SD Card Duration Hour" entries (lib/schema.ts's
 * sd_card_durations.duration, e.g. "603:16:28" — the hours part can go well past 24 once several
 * entries are added together, same as the Google Sheet this used to be tracked in by hand).
 */

/** "H:MM:SS" (or "HH:MM:SS", or just "MM:SS") → total seconds. Blank or unparseable → 0. */
export function parseHms(value: string | undefined): number {
  const parts = (value ?? "").trim().split(":").map((p) => Number(p));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) {
    const [h, m, s] = parts;
    return h * 3600 + m * 60 + s;
  }
  if (parts.length === 2) {
    const [m, s] = parts;
    return m * 60 + s;
  }
  if (parts.length === 1) return parts[0] * 3600; // a bare number is treated as hours
  return 0;
}

/** Total seconds → "H:MM:SS" (hours unpadded, can exceed 24; minutes/seconds always 2 digits). A
 *  negative total (e.g. "missing hours" going the other way) keeps a leading "-". */
export function formatHms(totalSeconds: number): string {
  const sign = totalSeconds < 0 ? "-" : "";
  const abs = Math.round(Math.abs(totalSeconds));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  return `${sign}${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Sum a list of "H:MM:SS" duration strings, in seconds. */
export function sumHms(values: (string | undefined)[]): number {
  return values.reduce((total, v) => total + parseHms(v), 0);
}

/** Human-readable elapsed time, not a clock. Round once before choosing the leading unit. */
export function durationSeconds(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  const seconds = Math.round(value);
  if (seconds < 60) return `${seconds}s`;
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}h ${pad(minutes)}` : minutes}m ${pad(seconds % 60)}s`;
}

export function durationMinutes(value: number | null): string {
  return value === null ? "—" : durationSeconds(value * 60);
}

export function durationHours(value: number): string {
  return durationSeconds(value * 3600);
}

/** Needs attention: show completed 24-hour days and the remaining hours and minutes. */
export function attentionDuration(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "—";
  // Recover elapsed milliseconds first so an exact minute isn't lost to floating-point division.
  const minutes = Math.floor(Math.round(hours * 3_600_000) / 60_000);
  const days = Math.floor(minutes / 1440);
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  if (!days && !h) return `${m}m`;
  return `${days ? `${days}d ` : ""}${h}h ${String(m).padStart(2, "0")}m`;
}

/** Keep unrecognized historical values visible instead of treating them as zero. */
export function displayHms(value?: string): string {
  const text = value?.trim();
  if (!text) return "—";
  return /^\d+(?::\d{1,2}){0,2}$/.test(text) ? durationSeconds(parseHms(text)) : text;
}