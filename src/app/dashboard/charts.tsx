import Link from "next/link";
import type { ActivityDay } from "@/lib/dashboard";
import styles from "./dashboard.module.css";

// Formatters built once (creating one per call was a big share of dashboard CPU time).
const NUM = new Intl.NumberFormat("en-IN");
const SHORT_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const n = (v: number) => NUM.format(v);
const shortDate = (iso: string) => SHORT_DATE.format(new Date(`${iso}T00:00:00Z`));

export interface BarRow {
  key: string;
  label: string;
  value: number;
  href: string;
  tip: string;
}

/** One series, one color: bars show magnitude, the value sits at the tip. Each row links to the filtered list. */
export function BarList({ rows }: { rows: BarRow[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className={styles.bars}>
      {rows.map((r) => (
        <Link key={r.key} href={r.href} className={`${styles.barRow} ${styles.tip}`} data-tip={r.tip}>
          <span className={styles.barLabel}>{r.label}</span>
          <span className={styles.barTrack}>
            <span className={styles.bar} style={{ width: `${(r.value / max) * 82}%` }} />
            <span className={styles.barValue}>{n(r.value)}</span>
          </span>
        </Link>
      ))}
    </div>
  );
}

// Round a maximum up to 1, 2, 5 x 10^n so the axis ticks are clean numbers.
function niceMax(v: number) {
  if (v <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 5, 10].map((m) => m * mag).find((c) => c >= v) ?? v);
}

const SERIES = [
  { key: "sent", label: "Sent", color: "var(--series-1)" },
  { key: "received", label: "Received", color: "var(--series-2)" },
  { key: "corrected", label: "Corrected", color: "var(--series-3)" },
] as const;

const PLOT_HEIGHT = 170;

/**
 * Items moved per day: stacked columns, 2px gaps, one shared axis, tooltip per day.
 * The day's total sits on top of each column (a data label). `unit` names what is counted, e.g. "SD cards".
 */
export function ActivityChart({ days, unit = "items" }: { days: ActivityDay[]; unit?: string }) {
  const totals = days.map((d) => d.sent + d.received + d.corrected);
  const top = niceMax(Math.max(0, ...totals));
  const ticks = [0, top / 2, top];
  const busy = days.filter((_, i) => totals[i] > 0).reverse();
  const mid = days[Math.floor(days.length / 2)];

  return (
    <>
      <div className={styles.legend}>
        {SERIES.map((s) => (
          <span key={s.key}>
            <i className={styles.swatch} style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className={styles.plotWrap} style={{ paddingTop: 14 }}>
        <div className={styles.plot} style={{ height: PLOT_HEIGHT }}>
          {ticks.slice(1).map((t) => (
            <div key={t} className={styles.gridLine} style={{ bottom: `${(t / top) * 100}%` }}>
              <span>{n(t)}</span>
            </div>
          ))}
          <div className={styles.cols}>
            {days.map((d, i) => (
              <div
                key={d.date}
                className={`${styles.col} ${styles.tip}`}
                tabIndex={0}
                data-tip={`${shortDate(d.date)} · ${unit}\nSent ${d.sent}\nReceived ${d.received}\nCorrected ${d.corrected}\nTotal ${totals[i]}`}
                aria-label={`${shortDate(d.date)}: ${d.sent} ${unit} sent, ${d.received} received, ${d.corrected} corrected`}
              >
                {totals[i] > 0 && (
                  <span className={styles.colLabel} style={{ bottom: `calc(${(totals[i] / top) * 100}% + 3px)` }} aria-hidden="true">
                    {n(totals[i])}
                  </span>
                )}
                <div className={styles.stack}>
                  {SERIES.map((s) =>
                    d[s.key] > 0 ? (
                      <div
                        key={s.key}
                        className={styles.seg}
                        style={{ height: `${(d[s.key] / top) * 100}%`, background: s.color }}
                      />
                    ) : null,
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className={styles.xAxis}>
        <span>{shortDate(days[0].date)}</span>
        <span>{shortDate(mid.date)}</span>
        <span>{shortDate(days[days.length - 1].date)}</span>
      </div>

      <details className={styles.details}>
        <summary>Table view</summary>
        {busy.length === 0 ? (
          <p className={styles.muted}>No handovers in this period.</p>
        ) : (
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th className={styles.num}>Sent</th>
                  <th className={styles.num}>Received</th>
                  <th className={styles.num}>Corrected</th>
                </tr>
              </thead>
              <tbody>
                {busy.map((d) => (
                  <tr key={d.date}>
                    <td>{shortDate(d.date)}</td>
                    <td className={styles.num}>{d.sent}</td>
                    <td className={styles.num}>{d.received}</td>
                    <td className={styles.num}>{d.corrected}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </>
  );
}
export interface ColumnSeries {
  label: string;
  color: string;
}

export interface Column {
  key: string;
  /** shown under the column (blank to skip) */
  label: string;
  /** one value per series, stacked bottom to top */
  values: number[];
  /** tooltip title, e.g. "9 AM" or "Mon" */
  title: string;
}

const fmt = (v: number, decimals: number) =>
  decimals ? new Intl.NumberFormat("en-IN", { maximumFractionDigits: decimals }).format(v) : n(Math.round(v));

/**
 * Stacked columns with a label under every column (hours, weekdays, weeks). Same look as ActivityChart.
 * `decimals` > 0 for averages.
 */
export function ColumnChart({
  columns,
  series,
  unit,
  decimals = 0,
  wide = false,
}: {
  columns: Column[];
  series: ColumnSeries[];
  unit: string;
  decimals?: number;
  /** fewer, wider columns (weekdays, weeks) */
  wide?: boolean;
}) {
  const totals = columns.map((c) => c.values.reduce((s, v) => s + v, 0));
  const top = niceMax(Math.max(0, ...totals));
  const ticks = [top / 2, top];
  const colStyle = wide ? { maxWidth: 72 } : undefined;
  return (
    <>
      {series.length > 1 && (
        <div className={styles.legend}>
          {series.map((s) => (
            <span key={s.label}>
              <i className={styles.swatch} style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div className={styles.plotWrap} style={{ paddingTop: 14 }}>
        <div className={styles.plot} style={{ height: PLOT_HEIGHT }}>
          {ticks.map((t) => (
            <div key={t} className={styles.gridLine} style={{ bottom: `${(t / top) * 100}%` }}>
              <span>{fmt(t, 0)}</span>
            </div>
          ))}
          <div className={styles.cols} style={wide ? { justifyContent: "space-around" } : undefined}>
            {columns.map((c, i) => {
              const tip = [`${c.title} · ${unit}`, ...series.map((s, k) => `${s.label} ${fmt(c.values[k] ?? 0, decimals)}`)];
              if (series.length > 1) tip.push(`Total ${fmt(totals[i], decimals)}`);
              return (
                <div
                  key={c.key}
                  className={`${styles.col} ${styles.tip}`}
                  style={colStyle}
                  tabIndex={0}
                  data-tip={tip.join("\n")}
                  aria-label={tip.join(", ")}
                >
                  {totals[i] > 0 && (
                    <span className={styles.colLabel} style={{ bottom: `calc(${(totals[i] / top) * 100}% + 3px)` }} aria-hidden="true">
                      {fmt(totals[i], wide ? decimals : Math.min(decimals, totals[i] < 10 ? 1 : 0))}
                    </span>
                  )}
                  <div className={styles.stack}>
                    {series.map((s, k) =>
                      (c.values[k] ?? 0) > 0 ? (
                        <div key={s.label} className={styles.seg} style={{ height: `${((c.values[k] ?? 0) / top) * 100}%`, background: s.color }} />
                      ) : null,
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className={styles.xAxis} style={{ justifyContent: wide ? "space-around" : undefined, gap: 2 }}>
        {columns.map((c) => (
          <span key={c.key} style={{ flex: "1 1 0", maxWidth: wide ? 72 : 24, textAlign: "center", whiteSpace: "nowrap" }}>
            {c.label}
          </span>
        ))}
      </div>
    </>
  );
}
