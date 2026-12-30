export type Preset = "today" | "week" | "month" | "custom";
const DAY = 86400000;
const shift = (day: string, n: number) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);

export function periods(today: string) {
  return [
    { key: "today", label: "Today", from: today },
    { key: "week", label: "7 days", from: shift(today, -6) },
    { key: "month", label: "This month", from: today.slice(0, 8) + "01" },
  ] as const;
}

export function selectedPeriod(from: string, to: string, today: string, requested?: string): Preset {
  const matches = periods(today).filter((p) => p.from === from && to === today);
  // On the 1st or 7th, two shortcuts cover the same dates but compare different periods.
  if (requested === "custom") return "custom";
  return matches.find((p) => p.key === requested)?.key ?? matches[0]?.key ?? "custom";
}

export function previousRange(from: string, to: string, preset: Preset) {
  const last = shift(from, -1);
  if (preset === "month") {
    const end = last.slice(0, 8) + to.slice(8);
    return { from: last.slice(0, 8) + "01", to: end < last ? end : last };
  }
  const days = (Date.parse(to) - Date.parse(from)) / DAY + 1;
  return { from: shift(from, -days), to: last };
}

export function validAnalyticsFilters({
  from,
  to,
  fo,
  ops,
  hub,
}: {
  from: string;
  to: string;
  fo: string;
  ops: string;
  hub: string;
}) {
  const valid = (d: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(d) &&
    d >= "1900-01-01" &&
    d <= "2100-12-31" &&
    Number.isFinite(Date.parse(d)) &&
    shift(d, 0) === d;
  return (
    valid(from) &&
    valid(to) &&
    from <= to &&
    [fo, ops, hub].every((v) => v.length <= 256 && !/[\u0000-\u001f]/.test(v))
  );
}
