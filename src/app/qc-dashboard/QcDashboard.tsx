"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { QcCheck, QcSheetData } from "@/lib/qc-sheet";
import { istHourOf } from "@/lib/time";
import { Icon, type IconName } from "../dashboard/icons";
import QcTrend from "./QcTrend";
import { last24Hours } from "./trend-data";
import s from "./qc.module.css";

type Period = "today" | "24h" | "yesterday" | "7" | "30" | "month" | "all";
const FEED = 60;
type Tally = { t: number; p: number; f: number };

const pct = (a: number, b: number) => (b ? `${Math.round((a * 100) / b)}%` : "–");
const pct1 = (a: number, b: number) => (b ? `${((a * 100) / b).toFixed(1)}%` : "–");
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const reasonsOf = (r: QcCheck) => r[6].split(",").map((x) => x.trim()).filter(Boolean);
const tally = (): Tally => ({ t: 0, p: 0, f: 0 });
const add = (o: Tally, r: QcCheck) => {
  o.t++;
  if (r[4] === "Pass") o.p++;
  else if (r[4] === "Fail") o.f++;
};

/** Part 1 of the QC dashboard page: the numbers, cities, fail reasons and operators. */
export default function QcDashboard({ data, today, now }: { data: QcSheetData; today: string; now: number }) {
  const [period, setPeriod] = useState<Period>("today");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [city, setCity] = useState("");
  const [sort, setSort] = useState<"rate" | "total" | "fail">("rate");
  const [shown, setShown] = useState<{ title: string; list: QcCheck[] } | null>(null);
  const [find, setFind] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (shown) dialog.current?.showModal();
  }, [shown]);

  const cities = useMemo(() => [...new Set(data.checks.map((r) => r[2]))].sort(), [data.checks]);

  const [a, b] = useMemo((): [string, string] => {
    if (from || to) return [from || "0000", to || "9999"];
    if (period === "today" || period === "24h") return [today, today];
    if (period === "yesterday") return [addDays(today, -1), addDays(today, -1)];
    if (period === "month") return [`${today.slice(0, 8)}01`, today];
    if (period === "all") return ["0000", "9999"];
    return [addDays(today, 1 - Number(period)), today];
  }, [period, from, to, today]);

  const rolling = useMemo(() =>
    period === "24h" && !from && !to ? last24Hours(data.checks, now, city) : null,
  [period, from, to, data.checks, now, city]);
  const v = useMemo(() => {
    const rows = rolling?.rows ?? data.checks.filter((r) => r[0] >= a && r[0] <= b && (!city || r[2] === city));
    const pass = rows.filter((r) => r[4] === "Pass");
    const fail = rows.filter((r) => r[4] === "Fail");
    const damaged = rows.filter((r) => r[5]);

    const byCity = new Map<string, Tally>();
    const byOp = new Map<string, Tally>(data.operators.map((n) => [n, tally()]));
    for (const r of rows) {
      if (!byCity.has(r[2])) byCity.set(r[2], tally());
      add(byCity.get(r[2])!, r);
      if (!byOp.has(r[1])) byOp.set(r[1], tally());
      add(byOp.get(r[1])!, r);
    }

    const byReason = new Map<string, { n: number; cities: Map<string, number>; list: QcCheck[] }>();
    for (const r of fail) {
      for (const x of reasonsOf(r)) {
        if (!byReason.has(x)) byReason.set(x, { n: 0, cities: new Map(), list: [] });
        const o = byReason.get(x)!;
        o.n++;
        o.cities.set(r[2], (o.cities.get(r[2]) ?? 0) + 1);
        o.list.push(r);
      }
    }
    const reasons = [...byReason.entries()].sort((x, y) => y[1].n - x[1].n);
    const unused = data.reasons.filter((x) => !byReason.has(x)).length;

    return {
      rows, pass, fail, damaged, reasons, unused,
      cities: [...byCity.entries()].sort((x, y) => y[1].t - x[1].t),
      ops: [...byOp.entries()],
    };
  }, [data, a, b, city, rolling]);

  const board = useMemo(
    () =>
      v.ops
        .filter(([, o]) => o.t > 0)
        .sort(([, x], [, y]) =>
          sort === "total" ? y.t - x.t : sort === "fail" ? y.f - x.f : y.p / y.t - x.p / x.t || y.t - x.t,
        ),
    [v.ops, sort],
  );

  // Newest first: the server already sorts by day, then by entry time.
  const recent = useMemo(() => {
    const words = find.trim().toLowerCase();
    return words ? v.rows.filter((r) => `${r[3]} ${r[1]} ${r[2]} ${r[4]} ${r[6]} ${r[7]}`.toLowerCase().includes(words)) : v.rows;
  }, [v.rows, find]);
  const pickPeriod = (p: Period) => { setPeriod(p); setFrom(""); setTo(""); };
  const timeOf = (r: QcCheck) => (r[0] === today && r[8].length >= 16 ? r[8].slice(11, 16) : `${r[0].slice(8, 10)}/${r[0].slice(5, 7)}`);

  const citiesText = (m: Map<string, number>) =>
    [...m.entries()].sort((x, y) => y[1] - x[1]).map(([c, n]) => `${c} (${n})`).join(", ");
  const show = (title: string, list: QcCheck[]) => setShown({ title, list });
  const maxReason = v.reasons[0]?.[1].n ?? 1;

  const kpi = (label: string, value: string | number, list: QcCheck[], icon: IconName, tone = "") => (
    <button key={label} type="button" className={s.kpi} onClick={() => show(label, list)}>
      <span className={s.kpiLabel}>{label}<Icon name={icon} size={15} /></span>
      <span className={`${s.kpiValue} ${tone}`}>{value}</span>
      <span className={s.kpiHint}>View checks</span>
    </button>
  );

  return (
    <>
      <div className={s.overview}>
        <section className={`${s.card} ${s.filterCard}`} aria-label="Filters">
        <div className={s.filters}>
          <label>
            Period
            <select value={from || to ? "custom" : period} onChange={(e) => pickPeriod(e.target.value as Period)}>
              {(from || to) && <option value="custom" disabled>Custom dates</option>}
              <option value="today">Today</option>
              <option value="24h">Last 24 hours</option>
              <option value="yesterday">Yesterday</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="month">This month</option>
              <option value="all">All time</option>
            </select>
          </label>
          <label>
            Start date
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            End date
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label>
            City
            <select value={city} onChange={(e) => setCity(e.target.value)}>
              <option value="">All cities</option>
              {cities.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </label>
          <button type="button" className={s.button} onClick={() => { setFrom(""); setTo(""); }}>Clear dates</button>
        </div>
        </section>

        <div className={s.main}>
          <div className={s.kpis}>
            {kpi("Total QC", v.rows.length, v.rows, "layers")}
            {kpi("Pass", v.pass.length, v.pass, "check", s.good)}
            {kpi("Fail", v.fail.length, v.fail, "alert", s.bad)}
            {kpi("Damaged", v.damaged.length, v.damaged, "wrench", s.warn)}
            {kpi("Pass rate", pct(v.pass.length, v.rows.length), v.pass, "shield")}
            {kpi("Fail rate", pct(v.fail.length, v.rows.length), v.fail, "activity", s.bad)}
          </div>
          <section className={s.trend}>
            <QcTrend
              rows={v.rows}
              rolling={rolling}
              todayHour={!rolling && a === today && b === today ? istHourOf(now) : undefined}
            />
          </section>
        </div>

        <div className={s.activity}>
          <section className={s.activityIn}>
            <h2>Latest checks</h2>
            <div className={s.periods} role="group" aria-label="Period">
              {([["today", "Today"], ["yesterday", "Yesterday"], ["7", "7 days"]] as const).map(([p, label]) => {
                const on = period === p && !from && !to;
                return (
                  <button key={p} type="button" aria-pressed={on} className={on ? s.periodOn : s.period} onClick={() => pickPeriod(p)}>{label}</button>
                );
              })}
            </div>
            <label className={s.search}>
              <Icon name="search" size={16} />
              <input type="search" aria-label="Search latest checks" placeholder="IC, operator or reason" value={find} onChange={(e) => setFind(e.target.value)} />
            </label>
            <p className={s.count}><b>{recent.length}</b> {recent.length === 1 ? "check" : "checks"}{find.trim() ? " found" : " in this period"}</p>
            {recent.length === 0 ? (
              <p className={s.empty}>{find.trim() ? "No checks match this search." : "No QC checks in this period."}</p>
            ) : (
              <ul className={s.feed}>
                {recent.slice(0, FEED).map((r, i) => (
                  <li key={i}>
                    <button type="button" className={s.feedRow} onClick={() => show(r[3] || "QC check", [r])}>
                      <span className={r[4] === "Pass" ? s.markPass : r[4] === "Fail" ? s.markFail : s.mark}>
                        <Icon name={r[4] === "Pass" ? "check" : r[4] === "Fail" ? "alert" : "clock"} size={17} />
                      </span>
                      <span>
                        <b>{r[3] || "No IC number"} {r[4] === "Pass" ? "passed" : r[4] === "Fail" ? "failed" : r[4]}</b>
                        <small>{r[4] === "Fail" && r[6] ? r[6] : r[1]}</small>
                        <small>{r[4] === "Fail" && r[6] ? `${r[1]}, ${r[2]}` : r[2]}</small>
                      </span>
                      <time>{timeOf(r)}</time>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {recent.length > FEED && (
              <button type="button" className={s.chip} onClick={() => show("Latest checks", recent)}>View all {recent.length}</button>
            )}
          </section>
        </div>
      </div>

      <div className={s.lower}>
      <div className={s.two}>
        <section id="qc-cities" className={s.card}>
          <h2>City breakdown</h2>
          <div className={s.scroll}>
            <table className={s.table}>
              <thead><tr><th>City</th><th>Total</th><th>Pass</th><th>Fail</th><th>Pass rate</th><th>Fail rate</th></tr></thead>
              <tbody>
                {v.cities.length === 0 && <tr><td colSpan={6}>No QC checks in this period.</td></tr>}
                {v.cities.map(([c, o]) => (
                  <tr key={c}><td><button type="button" className={s.name} onClick={() => show(c, v.rows.filter((r) => r[2] === c))}>{c}</button></td><td>{o.t}</td><td>{o.p}</td><td>{o.f}</td><td>{pct(o.p, o.t)}</td><td className={o.f ? s.bad : undefined}>{pct(o.f, o.t)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="qc-operators" className={s.card}>
          <div className={s.cardHead}>
          <h2>Operator leaderboard</h2>
          <label className={s.sortBy}>
            Sort by{" "}
            <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
              <option value="rate">Best pass rate</option>
              <option value="total">Most checks</option>
              <option value="fail">Most fails</option>
            </select>
          </label>
          </div>
          <div className={s.scroll}>
            <table className={s.table}>
              <thead><tr><th>#</th><th>Operator</th><th>Total</th><th>Pass</th><th>Fail</th><th>Pass %</th><th>Fail %</th></tr></thead>
              <tbody>
                {board.length === 0 && <tr><td colSpan={7}>No QC checks in this period.</td></tr>}
                {board.map(([n, o], i) => (
                  <tr key={n}><td>{i + 1}</td><td><button type="button" className={s.name} onClick={() => show(n, v.rows.filter((r) => r[1] === n))}>{n}</button></td><td>{o.t}</td><td>{o.p}</td><td>{o.f}</td><td>{pct(o.p, o.t)}</td><td className={o.f ? s.bad : undefined}>{pct(o.f, o.t)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section id="qc-reasons" className={s.card}>
        <h2>
          Fail reason analysis <small>({v.fail.length} failed units)</small>
        </h2>
        {v.reasons.length === 0 ? (
          <p className={s.muted}>No fails in this period.</p>
        ) : (
          <>
            <p className={s.warnNote}>
              Most common fail reason: <b>{v.reasons[0][0]}</b> – {v.reasons[0][1].n} times ({pct1(v.reasons[0][1].n, v.fail.length)} of failed units)
            </p>
            <h3>Top 3 fail reasons</h3>
            <div className={s.top3}>
              {v.reasons.slice(0, 3).map(([x, o], i) => (
                <button key={x} type="button" onClick={() => show(x, o.list)}>
                  <small>#{i + 1}</small>
                  <b>{x}</b>
                  <small>{o.n} {o.n === 1 ? "time" : "times"} · {pct1(o.n, v.fail.length)} · {citiesText(o.cities)}</small>
                </button>
              ))}
            </div>
            <h3>Full breakdown</h3>
            <div className={s.scroll}>
              <table className={s.table}>
                <thead><tr><th>Reason</th><th>Count</th><th>% of failed units</th><th>City</th><th>IC numbers</th><th>Share</th></tr></thead>
                <tbody>
                  {v.reasons.map(([x, o]) => (
                    <tr key={x}>
                      <td>{x}</td>
                      <td>{o.n}</td>
                      <td>{pct1(o.n, v.fail.length)}</td>
                      <td>{citiesText(o.cities)}</td>
                      <td>
                        <button type="button" className={s.chip} onClick={() => show(x, o.list)}>View IC numbers ({o.n})</button>
                      </td>
                      <td className={s.barCell}>
                        <div className={s.bar}><i style={{ width: `${(o.n * 100) / maxReason}%` }} className={s.barBad} /></div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className={s.foot}>
              One failed unit can have several reasons, so the percentages can add up to more than 100%. {v.unused} other reasons had no fails in this period.
            </p>
          </>
        )}
      </section>

      <section id="qc-progress" className={s.card}>
        <h2>Operator progress</h2>
        <p className={s.foot}>Follows the date filter above.</p>
        <div className={s.kpis}>
          <div className={s.kpiStatic}><span className={s.kpiLabel}>Total count</span><span className={s.kpiValue}>{v.rows.length}</span></div>
          <div className={s.kpiStatic}><span className={s.kpiLabel}>Total pass</span><span className={`${s.kpiValue} ${s.good}`}>{v.pass.length}</span></div>
          <div className={s.kpiStatic}><span className={s.kpiLabel}>Total fail</span><span className={`${s.kpiValue} ${s.bad}`}>{v.fail.length}</span></div>
        </div>
        <div className={s.scroll}>
          <table className={s.table}>
            <thead><tr><th>Operator</th><th>Total count</th><th>Total pass</th><th>Total fail</th><th>Pass %</th></tr></thead>
            <tbody>
              {v.ops.map(([n, o]) => (
                <tr key={n}>
                  <td>{n}</td><td>{o.t}</td><td>{o.p}</td><td>{o.f}</td>
                  <td className={s.barCell}>
                    <div className={s.barRow}><div className={s.bar}><i style={{ width: `${o.t ? (o.p * 100) / o.t : 0}%` }} className={s.barGood} /></div><span>{pct(o.p, o.t)}</span></div>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td>Total</td><td>{v.rows.length}</td><td>{v.pass.length}</td><td>{v.fail.length}</td><td /></tr></tfoot>
          </table>
        </div>
      </section>

      </div>

      <dialog ref={dialog} className={s.dialog} onClose={() => setShown(null)}>
        {shown && (
          <div className={s.dialogIn}>
            <header>
              <h3>{shown.title} ({shown.list.length})</h3>
              <button type="button" className={s.chip} onClick={() => dialog.current?.close()}>Close</button>
            </header>
            <div className={s.scroll}>
              <table className={s.table}>
                <thead><tr><th>Date</th><th>IC number</th><th>Operator</th><th>City</th><th>Result</th><th>Damaged</th><th>Fail reasons</th></tr></thead>
                <tbody>
                  {shown.list.map((r, i) => (
                    <tr key={i}>
                      <td className={s.nowrap}>{r[0]}</td><td className={s.nowrap}>{r[3]}</td><td>{r[1]}</td><td>{r[2]}</td>
                      <td className={s.nowrap}><span className={r[4] === "Pass" ? s.pillPass : s.pillFail}>{r[4]}</span></td>
                      <td>{r[5] ? "Yes" : ""}</td><td>{r[6]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}
