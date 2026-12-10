import Link from "next/link";
import type { CSSProperties } from "react";
import { rupees, type TravelBar, type TravelSummary } from "@/lib/travel";
import { n } from "./charts";
import styles from "./dashboard.module.css";

const control: CSSProperties = { padding: "8px 10px", border: "1px solid #c9c9c9", borderRadius: 8, background: "#fff", font: "inherit" };
const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, fontSize: "0.85rem", color: "#475569" };

/**
 * Dashboard → Travel Desk (travel desk team and admins): spend and bookings for the chosen dates, split by
 * where it was paid from, mode, IFO, who booked, route and month, plus the kit carried. Bars open the
 * Travel Desk filtered to that row where it has a matching filter.
 */
export function TravelSummaryCard({ s, keep }: { s: TravelSummary; keep: Record<string, string> }) {
  const range = s.from || s.to ? `${s.from || "start"} to ${s.to || "today"}` : "All time";
  const dates = (q: Record<string, string>) => {
    const p = new URLSearchParams(q);
    if (s.from) p.set("from", s.from);
    if (s.to) p.set("to", s.to);
    return `/travel?${p}`;
  };
  const kpis: [string, string, string?][] = [
    ["Total spend", rupees(s.total), `${n(s.bookings)} bookings · ${n(s.expenses)} other expenses`],
    ["Bookings spend", rupees(s.bookingSpend), s.noAmount ? `${n(s.noAmount)} without an amount` : undefined],
    ["Other expenses", rupees(s.expenseSpend)],
    ["Bookings", n(s.bookings), `${n(s.travel)} travel · ${n(s.stays)} stays`],
    ["Average per booking", rupees(s.bookings - s.noAmount > 0 ? Math.round(s.bookingSpend / (s.bookings - s.noAmount)) : 0)],
  ];
  return (
    <section className={styles.card} id="travel" aria-label="Travel Desk" style={{ minWidth: 0, scrollMarginTop: 16 }}>
      <div className={styles.sectionHead}>
        <h2>Travel Desk · {range}</h2>
        <Link href={dates({})}>Open Travel Desk →</Link>
      </div>
      <form method="get" action="/dashboard#travel" style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
        {Object.entries(keep).map(([k, v]) => (
          <input key={k} type="hidden" name={k} value={v} />
        ))}
        <label style={field}>
          From date
          <input type="date" name="tfrom" defaultValue={s.from} style={control} />
        </label>
        <label style={field}>
          To date
          <input type="date" name="tto" defaultValue={s.to} style={control} />
        </label>
        <button type="submit" style={{ ...control, cursor: "pointer" }}>Show</button>
        {(s.from || s.to) && <Link href={`/dashboard?${new URLSearchParams(keep)}#travel`}>All time</Link>}
      </form>
      {s.from || s.to ? (
        s.noDate === 0 && <p className={styles.muted}>Bookings without a date are left out when dates are picked.</p>
      ) : (
        s.noDate > 0 && <p className={styles.muted}>Includes {n(s.noDate)} bookings without a date.</p>
      )}

      <div className={styles.kpiGrid}>
        {kpis.map(([label, value, hint]) => (
          <div key={label} className={styles.kpi}>
            <span className={styles.kpiBody}>
              <span className={styles.kpiLabel}>{label}</span>
              <span className={styles.kpiValue}>{value}</span>
              {hint && <span className={styles.kpiHint}>{hint}</span>}
            </span>
          </div>
        ))}
      </div>

      <div className={styles.grid2}>
        <Bars title="Spend by paid from" rows={s.byPaid} href={(r) => (r.key ? dates({ paid: r.key }) : undefined)} />
        <Bars title="Spend by flight / cab" rows={s.byMode} />
        <Bars title="Top IFOs by spend" rows={s.byIfo} href={(r) => (r.key ? dates({ ifo: r.key }) : undefined)} />
        <Bars title="Bookings by who booked" rows={s.byBooker} />
        <Bars title="Busiest routes" rows={s.byRoute} byCount />
        <Bars title="Spend by month" rows={s.byMonth} />
      </div>

      <div>
        <h3 style={{ margin: "4px 0 8px", fontSize: "0.95rem" }}>Kit carried</h3>
        <div className={styles.kpiGrid}>
          {s.kit.map((k) => (
            <div key={k.label} className={styles.kpi}>
              <span className={styles.kpiBody}>
                <span className={styles.kpiLabel}>{k.label}</span>
                <span className={styles.kpiValue}>{n(k.count)}</span>
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/** Bars sized by spend (or by number of bookings), with both shown at the tip. */
function Bars({ title, rows, href, byCount }: { title: string; rows: TravelBar[]; href?: (r: TravelBar) => string | undefined; byCount?: boolean }) {
  const val = (r: TravelBar) => (byCount ? r.count : r.spend);
  const max = Math.max(1, ...rows.map(val));
  return (
    <div style={{ minWidth: 0 }}>
      <h3 style={{ margin: "4px 0 8px", fontSize: "0.95rem" }}>{title}</h3>
      {rows.length === 0 ? (
        <p className={styles.muted}>Nothing for these dates.</p>
      ) : (
        <div className={styles.bars}>
          {rows.map((r) => {
            const tip = `${r.label}: ${rupees(r.spend)} · ${n(r.count)} booking${r.count === 1 ? "" : "s"}`;
            const body = (
              <>
                <span className={styles.barLabel}>{r.label}</span>
                <span className={styles.barTrack}>
                  <span className={styles.bar} style={{ width: `${(val(r) / max) * 70}%` }} />
                  <span className={styles.barValue}>{byCount ? `${n(r.count)} · ${rupees(r.spend)}` : `${rupees(r.spend)} · ${n(r.count)}`}</span>
                </span>
              </>
            );
            const link = href?.(r);
            return link ? (
              <Link key={r.label} href={link} className={`${styles.barRow} ${styles.tip}`} data-tip={tip}>{body}</Link>
            ) : (
              <div key={r.label} className={`${styles.barRow} ${styles.tip}`} data-tip={tip}>{body}</div>
            );
          })}
        </div>
      )}
    </div>
  );
}
