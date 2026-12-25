"use client";

import { useMemo, useState } from "react";
import type { QcCheck, QcSheetData } from "@/lib/qc-sheet";
import s from "./qc.module.css";

type Period = "day" | "week" | "month" | "year" | "all";
const PAGE = 200;

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const reasonsOf = (r: QcCheck) => r[6].split(",").map((x) => x.trim()).filter(Boolean);
const enteredAt = (v: string) => {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})/.exec(v);
  if (!m) return v;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1];
  return `${m[3]} ${mon} ${m[1]}, ${m[4]}:${m[5]}`;
};
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Part 2 of the QC dashboard page: every QC check as a list, with filters and a CSV download. Read only. */
export default function QcEntries({ data, today }: { data: QcSheetData; today: string }) {
  const [q, setQ] = useState("");
  const [period, setPeriod] = useState<Period>("day");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [result, setResult] = useState("");
  const [ic, setIc] = useState("");
  const [city, setCity] = useState("");
  const [op, setOp] = useState("");
  const [reason, setReason] = useState("");
  const [limit, setLimit] = useState(PAGE);

  const lists = useMemo(() => {
    const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return {
      cities: uniq(data.checks.map((r) => r[2])),
      ops: uniq([...data.operators, ...data.checks.map((r) => r[1])]),
      ics: uniq(data.checks.map((r) => r[3])),
      reasons: uniq([...data.reasons, ...data.checks.flatMap(reasonsOf)]),
    };
  }, [data]);

  const [a, b] = useMemo((): [string, string] => {
    if (from || to) return [from || "0000", to || "9999"];
    if (period === "day") return [today, today];
    if (period === "week") return [addDays(today, -6), today];
    if (period === "month") return [`${today.slice(0, 8)}01`, today];
    if (period === "year") return [`${today.slice(0, 5)}01-01`, today];
    return ["0000", "9999"];
  }, [period, from, to, today]);

  const rows = useMemo(() => {
    const words = q.trim().toLowerCase();
    const icWanted = ic.trim().toLowerCase();
    return data.checks.filter(
      (r) =>
        r[0] >= a &&
        r[0] <= b &&
        (!result || r[4] === result) &&
        (!icWanted || r[3].toLowerCase() === icWanted) &&
        (!city || r[2] === city) &&
        (!op || r[1] === op) &&
        (!reason || reasonsOf(r).includes(reason)) &&
        (!words || `${r[3]} ${r[1]} ${r[2]} ${r[6]} ${r[7]}`.toLowerCase().includes(words)),
    );
  }, [data.checks, a, b, result, ic, city, op, reason, q]);

  const reset = () => {
    setQ(""); setPeriod("day"); setFrom(""); setTo(""); setResult(""); setIc(""); setCity(""); setOp(""); setReason(""); setLimit(PAGE);
  };

  const download = () => {
    const head = ["Entered at", "Date", "Operator", "City", "IC", "Result", "Damaged", "Fail reasons", "Comment"];
    const body = rows.map((r) => [r[8], r[0], r[1], r[2], r[3], r[4], r[5] ? "Yes" : "No", r[6], r[7]].map(csvCell).join(","));
    const blob = new Blob([`\ufeff${[head.join(","), ...body].join("\n")}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `qc-entries-${a === "0000" ? "all" : a}-to-${b === "9999" ? today : b}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const pass = rows.filter((r) => r[4] === "Pass").length;

  return (
    <>
    <div className={s.overview}>
    <section className={`${s.card} ${s.filterCard}`} aria-label="Filters">
      <div className={s.filters}>
        <label className={s.grow}>
          Search IC / operator / city / reason
          <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} placeholder="Type to search" />
        </label>
        <label>
          Period
          <select value={period} onChange={(e) => { setPeriod(e.target.value as Period); setFrom(""); setTo(""); setLimit(PAGE); }}>
            <option value="day">Today</option>
            <option value="week">Last 7 days</option>
            <option value="month">This month</option>
            <option value="year">This year</option>
            <option value="all">All time</option>
          </select>
        </label>
        <label>
          From date
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          To date
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <div className={s.filters}>
        <label>
          Result
          <select value={result} onChange={(e) => setResult(e.target.value)}>
            <option value="">Pass and fail</option>
            <option value="Pass">Pass</option>
            <option value="Fail">Fail</option>
          </select>
        </label>
        <label>
          IC number
          <input list="qc-ic-list" value={ic} onChange={(e) => setIc(e.target.value)} placeholder="e.g. IC-250" size={10} />
          <datalist id="qc-ic-list">
            {lists.ics.map((x) => (
              <option key={x} value={x} />
            ))}
          </datalist>
        </label>
        <label>
          City
          <select value={city} onChange={(e) => setCity(e.target.value)}>
            <option value="">All cities</option>
            {lists.cities.map((x) => (
              <option key={x} value={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Operator
          <select value={op} onChange={(e) => setOp(e.target.value)}>
            <option value="">All operators</option>
            {lists.ops.map((x) => (
              <option key={x} value={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Fail reason
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="">All reasons</option>
            {lists.reasons.map((x) => (
              <option key={x} value={x}>{x}</option>
            ))}
          </select>
        </label>
        <button type="button" className={s.button} onClick={reset}>Clear filters</button>
      </div>
    </section>
    </div>

    <section className={`${s.card} ${s.lower}`}>
      <div className={s.cardHead}>
      <h2>QC Record</h2>
      <button type="button" className={s.primary} onClick={download} disabled={rows.length === 0}>Download (CSV)</button>
      </div>
      <p className={s.muted}>
        {rows.length} {rows.length === 1 ? "entry" : "entries"} found · <span className={s.good}>{pass} pass</span> ·{" "}
        <span className={s.bad}>{rows.length - pass} fail</span>
      </p>

      <div className={s.scroll}>
        <table className={s.table}>
          <thead>
            <tr><th>Entered at</th><th>Date</th><th>Operator</th><th>City</th><th>IC</th><th>Result</th><th>Damaged</th><th>Reason / comment</th></tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={8}>No entries match these filters.</td></tr>}
            {rows.slice(0, limit).map((r, i) => (
              <tr key={i}>
                <td className={s.nowrap}>{enteredAt(r[8])}</td>
                <td className={s.nowrap}>{r[0]}</td>
                <td>{r[1]}</td>
                <td>{r[2]}</td>
                <td className={s.nowrap}>{r[3]}</td>
                <td><span className={r[4] === "Pass" ? s.pillPass : s.pillFail}>{r[4]}</span></td>
                <td>{r[5] ? "Yes" : ""}</td>
                <td>
                  {r[6]}
                  {r[7] && <span className={s.comment}>{r[6] ? " · " : ""}{r[7]}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > limit && (
        <button type="button" className={`${s.chip} ${s.more}`} onClick={() => setLimit(limit + PAGE)}>
          Show {Math.min(PAGE, rows.length - limit)} more ({rows.length - limit} not shown)
        </button>
      )}
    </section>
    </>
  );
}
