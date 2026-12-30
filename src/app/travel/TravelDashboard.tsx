"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  KINDS,
  addDays,
  daysIn,
  PAY_FILTERS,
  ROLE_FILTERS,
  filterMmt,
  isKind,
  isPay,
  kindOf,
  priorWindow,
  sectorOf,
  isActiveSector,
  sectorTable,
  sumOf,
  type MmtKind,
  type MmtRow,
  type SectorLine,
} from "@/lib/mmt";
import { sameCity } from "@/lib/booking-sheet";
import s from "./dashboard.module.css";

const COLOR: Record<MmtKind, string> = { flight: "#1f3a8a", cab: "#16a3e0", stay: "#13b27a", airbnb: "#f59e0b", baggage: "#8b5cf6" };
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

const rs = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const axis = (n: number) => (n >= 1e5 ? `₹${(n / 1e5).toFixed(1)}L` : `₹${Math.round(n / 1000)}k`);
/** Short amount for a bar label: ₹1.2L / ₹12k / ₹4.5k / ₹850. */
const tag = (n: number) => (n >= 1e5 ? `₹${(n / 1e5).toFixed(1)}L` : n >= 1e4 ? `₹${Math.round(n / 1000)}k` : n >= 1000 ? `₹${(n / 1000).toFixed(1)}k` : `₹${Math.round(n)}`);
const long = (d: string) => `${Number(d.slice(8))} ${MONTH[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
const short = (d: string) => `${Number(d.slice(8))} ${MON[Number(d.slice(5, 7)) - 1]}`;
const weekday = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; // Mon = 0

type Quick = "day" | "7" | "month" | "lastmonth" | "all" | "";

function quickRange(q: Quick, first: string, latest: string): [string, string] {
  if (q === "7") return [addDays(latest, -6), latest];
  if (q === "month") return [`${latest.slice(0, 8)}01`, latest];
  if (q === "lastmonth") {
    const end = addDays(`${latest.slice(0, 8)}01`, -1);
    return [`${end.slice(0, 8)}01`, end];
  }
  if (q === "all") return [first, latest];
  return [latest, latest];
}

interface Col {
  x: string;
  title: string;
  date?: string;
  range?: string;
  partial?: boolean;
  trips?: number;
  unavailable?: boolean;
  f: number;
  c: number;
  o: number;
}

function cols(rows: MmtRow[]): Pick<Col, "f" | "c" | "o"> {
  let f = 0, c = 0, o = 0;
  for (const r of rows) {
    const k = kindOf(r);
    if (k === "flight") f += r.amount;
    else if (k === "cab") c += r.amount;
    else o += r.amount;
  }
  return { f, c, o };
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function rangeLabel(start: string, end: string) {
  const startLabel = start.slice(0,4) === end.slice(0,4) ? short(start) : `${short(start)} ${start.slice(0,4)}`;
  return `${startLabel} – ${short(end)} ${end.slice(0,4)}`;
}

function weeklyTotals(reference: string, rows: MmtRow[], first: string, latest: string): Col[] {
  const start = addDays(reference, -28);
  return Array.from({length: 4}, (_, i) => {
    const date = addDays(start, i * 7);
    const end = addDays(date, 6);
    const entries = rows.filter(r => r.date >= date && r.date <= end);
    const x = `Week ${i + 1}`;
    const unavailable = end < first || date > latest;
    const partial = !unavailable && (date < first || end > latest);
    const title = `${x}, ${rangeLabel(date, end)}`;
    const trips = entries.length;
    return {
      x, date, range: `${short(date)} – ${short(end)}`, trips, unavailable, partial, ...cols(entries),
      title: unavailable ? title : `${title}, ${trips} trip${trips === 1 ? "" : "s"}${partial ? " (partial)" : ""}`,
    };
  });
}

function weekTrend(reference: string, offset: 7 | 14, rows: MmtRow[], first: string, latest: string) {
  const data = Array.from({length:7}, (_, i) => {
    const date = addDays(reference, i - offset);
    const x = `D-${offset - i}`;
    const trips = rows.filter(r => r.date === date);
    const unavailable = date < first || date > latest;
    const title = `${x}, ${short(date)}`;
    return {
      x, date, unavailable, trips: trips.length, ...cols(trips),
      title: unavailable ? title : `${title}, ${trips.length} trip${trips.length === 1 ? "" : "s"}`,
    };
  });
  const range = rangeLabel(data[0].date, data[6].date);
  const total = data.reduce((sum, d) => sum + d.f + d.c + d.o, 0);
  const trips = data.reduce((sum, d) => sum + d.trips, 0);
  const summary = data.every(d => d.unavailable)
    ? "No data available"
    : `${rs(total)} · ${trips} trip${trips === 1 ? "" : "s"}${data.some(d => d.unavailable) ? " · Partial week" : ""}`;
  return { data, range, summary };
}

const SPEND_PARTS = [
  ["f", "Flight", COLOR.flight],
  ["c", "Cab", COLOR.cab],
  ["o", "Stay / Other", COLOR.stay],
] as const;

function Keys() {
  return (
    <div className={s.keys}>
      {SPEND_PARTS.map(([, l, c]) => (
        <span key={l} className={s.key}>
          <i className={s.swatch} style={{ background: c }} />
          {l}
        </span>
      ))}
    </div>
  );
}

const describe = (d: Col) => d.unavailable ? `${d.title}: No data available`
  : `${d.title}: ${rs(d.f + d.c + d.o)} (Flight ${rs(d.f)} · Cab ${rs(d.c)} · Stay / Other ${rs(d.o)})`;

function WeeklySpend({ data }: { data: Col[] }) {
  // Use one rupee scale across all weeks, not a separate 100% scale per row.
  const credits = (d: Col) => SPEND_PARTS.reduce((n, [key]) => n + Math.max(0, -d[key]), 0);
  const left = Math.max(0, ...data.map(credits));
  const right = Math.max(0, ...data.map(d => d.f + d.c + d.o + credits(d)));
  const width = (n: number) => `${100 * n / (left + right || 1)}%`;
  return (
    <div className={s.weeklyPlot} role="img" aria-label={data.map(describe).join("; ")}>
      {data.map(d => {
        const total = d.f + d.c + d.o;
        return (
          <div key={d.date} className={s.weekRow}>
            <div className={s.weekInfo}>
              <strong>{d.x}</strong>
              <span>{d.range}</span>
            </div>
            <div className={s.weekBreakdown}>
              {d.unavailable ? <span className={s.small}>No data available</span> : <>
                <div className={s.weekTrack}>
                  {left > 0 && <span style={{width:width(left - credits(d))}} />}
                  {SPEND_PARTS.map(([key, , color]) => d[key] !== 0 && (
                    <span key={key} style={{width:width(Math.abs(d[key])), background:color, order:d[key] < 0 ? 1 : 2}} />
                  ))}
                  {left > 0 && <i style={{left:width(left)}} />}
                </div>
                <div className={s.weekAmounts}>
                  {SPEND_PARTS.map(([key, label, color]) => (
                    <div key={key}>
                      <span><i style={{background:color}} />{label}</span>
                      <b>{rs(d[key])}</b>
                    </div>
                  ))}
                </div>
              </>}
            </div>
            <div className={s.weekTotal}>
              <strong>{d.unavailable ? "—" : rs(total)}</strong>
              {!d.unavailable && <span>{d.trips} {d.trips === 1 ? "trip" : "trips"}{d.partial && " · Partial"}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Bar area height in px (chart 240px less the total label above the bar). */
const PLOT_PX = 222;

function Stacked({ data, sharedMax }: { data: Col[]; sharedMax?: number }) {
  if (!data.length) return <p className={s.empty}>No bookings in this range.</p>;
  const max = Math.max(1, sharedMax ?? 0, ...data.map((d) => d.f + d.c + d.o));
  // Smallest tidy step that fits the tallest bar, so the chart has no big empty band above the bars.
  const step = [1e3, 1e4, 1e5, 1e6, 1e7].flatMap((m) => [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8].map((k) => k * m)).find((v) => v * 5 >= max * 1.1) ?? 1e8;
  const top = step * 5;
  // Many days side by side (a whole month): label every other bar so the amounts and dates don't overlap.
  const every = data.length > 20 ? 2 : 1;
  return (
    <>
      <div className={s.chart} role="img" aria-label={data[0].date ? data.map(describe).join("; ") : "Spend chart"}>
        <div className={s.yaxis}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i}>{i === 0 ? "₹0k" : axis(i * step)}</span>
          ))}
        </div>
        <div className={s.plot}>
          {data.map((d, i) => {
            const t = d.f + d.c + d.o;
            return (
              <div
                key={i}
                className={s.col}
                title={describe(d)}
              >
                <span className={s.barLabel}>{d.unavailable ? "—" : (t > 0 || d.date) && i % every === 0 ? tag(t) : ""}</span>
                <div className={s.stack}>
                  {/* Each part carries its own amount (user 2026-12-21), when the part is tall enough to hold it. */}
                  {SPEND_PARTS.map(([k, , bg]) => {
                    const v = d[k];
                    // Every part shows its amount (user 2026-12-21): a part too thin for text is drawn 13px tall.
                    return (
                      <div key={k} className={s.seg} style={{ height: v > 0 ? Math.max(13, (v / top) * PLOT_PX) : 0, background: bg }}>
                        {v > 0 ? tag(v) : ""}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className={s.xlabels}>
        {data.map((d, i) => (
          <span key={i} className={s.xlabel}>
            {i % every === 0 ? d.x : ""}
            {d.date && <>
              <span className={s.weekDate}>{d.range ?? short(d.date)}</span>
              <span className={s.weekTrips}>{d.unavailable ? "—" : `${d.trips} trip${d.trips === 1 ? "" : "s"}${d.partial ? " · Partial" : ""}`}</span>
            </>}
          </span>
        ))}
      </div>
    </>
  );
}

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className={s.toggle}>
      {options.map(([v, l]) => (
        <button key={v} type="button" className={v === value ? s.togOn : s.tog} onClick={() => onChange(v)} aria-pressed={v === value}>
          {l}
        </button>
      ))}
    </div>
  );
}

function SectorRow({ line, zebra, total }: { line: SectorLine; zebra?: boolean; total?: boolean }) {
  const cell = (v: number, k: string) => (
    <td key={k} className={v ? s.td : s.tdZero}>
      {rs(v)}
    </td>
  );
  return (
    <tr className={total ? s.totalRow : zebra ? s.zebra : undefined}>
      <td className={s.tdName}>{line.sector}</td>
      {KINDS.map(([k]) => cell(line.byKind[k], k))}
      <td className={s.tdBold}>{rs(line.total)}</td>
      <td className={s.tdBold}>{line.entries}</td>
      {cell(line.byPay.wallet, "w")}
      {cell(line.byPay.card, "c")}
      {cell(line.byPay.other, "o")}
    </tr>
  );
}

export default function TravelDashboard({
  today,
  rows,
  readAt,
  undated,
  error,
  fullAccess,
  activeCities,
  initialFrom,
  initialTo,
  initialBy,
  initialRole,
  initialMode,
  initialPay,
  initialCity,
}: {
  today: string;
  rows: MmtRow[];
  readAt: number;
  undated: string[];
  error?: string;
  fullAccess: boolean;
  /** Cities with an active hub: only these are offered in the City filter (user 2026-12-21). */
  activeCities: string[];
  initialFrom: string;
  initialTo: string;
  initialBy: string;
  initialRole: string;
  initialMode: string;
  initialPay: string;
  initialCity: string;
}) {
  const router = useRouter();
  const dates = useMemo(() => rows.map((r) => r.date).sort(), [rows]);
  const first = dates[0] ?? "";
  const latest = dates.at(-1) ?? "";
  const hasPicked = DAY.test(initialFrom) && DAY.test(initialTo);
  const [quick, setQuick] = useState<Quick>(hasPicked ? "" : "day");
  const [from, setFrom] = useState(hasPicked ? initialFrom : latest);
  const [to, setTo] = useState(hasPicked ? initialTo : latest);
  const [by, setBy] = useState(initialBy);
  const shotRef = useRef<HTMLDivElement>(null);
  const [shooting, setShooting] = useState(false);
  const [role, setRole] = useState(ROLE_FILTERS.some(([k]) => k === initialRole) ? initialRole : "");
  const [mode, setMode] = useState(isKind(initialMode) ? initialMode : "");
  const [pay, setPay] = useState(isPay(initialPay) ? initialPay : "");
  const [city, setCity] = useState(initialCity);
  const [view1, setView1] = useState<"trend" | "daily" | "weekly">("trend");
  const [view2, setView2] = useState<"weeks" | "previous" | "week" | "month">("weeks");

  // New sheet rows show up on their own: the page asks the server again every minute.
  useEffect(() => {
    const t = setInterval(() => router.refresh(), 60_000);
    return () => clearInterval(t);
  }, [router]);

  // Following "Latest day" etc. as new rows (a new latest day) arrive.
  const [qf, qt] = quick ? quickRange(quick, first, latest) : [from, to];
  const [f, t] = qf <= qt ? [qf, qt] : [qt, qf];

  // Keep the address bar in step, so the view can be shared or reloaded.
  useEffect(() => {
    if (!f || !t) return;
    const p = new URLSearchParams({ from: f, to: t, ...(by ? { by } : {}), ...(role ? { role } : {}), ...(mode ? { mode } : {}), ...(pay ? { pay } : {}), ...(city ? { city } : {}) });
    window.history.replaceState(null, "", `/travel?${p}`);
  }, [f, t, by, role, mode, pay, city]);

  const bookers = useMemo(() => [...new Set(rows.map((r) => r.by))].sort(), [rows]);
  // City / Sector names, busiest first.
  const cities = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of rows) n.set(sectorOf(r), (n.get(sectorOf(r)) ?? 0) + 1);
    return [...n.entries()]
      .filter(([k]) => isActiveSector(k, activeCities, sameCity)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  }, [rows, activeCities]);
  const list = useMemo(() => (f && t ? filterMmt(rows, f, t, by, role, mode, pay, city) : []), [rows, f, t, by, role, mode, pay, city]);

  if (!rows.length) {
    return (
      <div className={s.root}>
        <div className={s.wrap}>
          <p className={s.links}>
            <Link href="/">← Home</Link>
          </p>
          <div className={s.card}>
            <h1 className={s.h3}>Travel Expense Analytics Report</h1>
            <p>
              {error
                ? `The MMT Bookings sheet could not be read: ${error}`
                : "The MMT Bookings sheet has no bookings with a date and an amount yet."}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const days = daysIn(f, t);
  const pw = priorWindow(f, t);
  const prior = sumOf(filterMmt(rows, pw.from, pw.to, by, role, mode, pay, city));
  const total = sumOf(list);
  const table = sectorTable(list);
  const priorLabel = days === 1 ? short(pw.from) : `${short(pw.from)} – ${short(pw.to)}`;
  const diff = total - prior;
  const pct = prior ? (Math.abs(diff) / prior) * 100 : 0;
  const amt = (k: MmtKind) => table.total.byKind[k];
  const share = (v: number) => (total ? (v / total) * 100 : 0);

  let acc = 0;
  const stops = KINDS.map(([k]) => {
    const p = share(amt(k));
    const stop = `${COLOR[k]} ${acc}% ${acc + p}%`;
    acc += p;
    return stop;
  });

  // D is today in India on the latest view, even when the sheet is a day behind.
  // Historical reports include the selected To date as the last completed day (D-1).
  const reference = t >= latest || t >= today ? today : addDays(t, 1);
  const trendRows = filterMmt(rows, addDays(reference, -28), addDays(reference, -1), by, role, mode, pay, city);
  const selectedWeek = weekTrend(reference, 7, trendRows, first, latest);
  const previousWeek = weekTrend(reference, 14, trendRows, first, latest);
  const sharedMax = view1 === "trend" && view2 === "previous"
    ? Math.max(...[...selectedWeek.data, ...previousWeek.data].map(d => d.f + d.c + d.o))
    : undefined;
  let chart1: Col[];
  if (view1 === "trend") {
    chart1 = selectedWeek.data;
  } else if (view1 === "daily") {
    const n = Math.min(days, 62);
    const start = addDays(t, -(n - 1));
    const every = n > 14 ? Math.ceil(n / 10) : 1;
    chart1 = Array.from({ length: n }, (_, i) => {
      const d = addDays(start, i);
      return { x: i % every === 0 ? short(d) : "", title: short(d), ...cols(list.filter((r) => r.date === d)) };
    });
  } else {
    const weeks = new Map<string, MmtRow[]>();
    for (const r of list) {
      const mon = addDays(r.date, -weekday(r.date));
      weeks.set(mon, [...(weeks.get(mon) ?? []), r]);
    }
    chart1 = [...weeks.keys()]
      .sort()
      .slice(-12)
      .map((k) => ({ x: `Wk ${short(k)}`, title: `Week of ${short(k)}`, ...cols(weeks.get(k)!) }));
  }

  // These chart windows never change the report, table or download dates.
  const todayOnly = f === today && t === today;
  const comparisonStart = !todayOnly ? f
    : view2 === "month" ? `${today.slice(0, 8)}01`
    : view2 === "week" ? addDays(today, -6) : f;
  // A month can exceed the 28-day trend window, so start from the full sheet.
  const comparisonRows = comparisonStart !== f
    ? filterMmt(rows, comparisonStart, t, by, role, mode, pay, city)
    : list;
  const chart2: Col[] =
    view2 === "weeks" ? weeklyTotals(reference, trendRows, first, latest) :
    view2 === "previous" ? previousWeek.data : view2 === "week"
      ? WEEKDAYS.map((x, i) => {
          const l = comparisonRows.filter((r) => weekday(r.date) === i);
          if (todayOnly) {
            const date = addDays(today, -((weekday(today) - i + 7) % 7));
            const unavailable = date < first || date > latest;
            const title = `${x}, ${short(date)}`;
            return { x, date, trips:l.length, unavailable, ...cols(l),
              title: unavailable ? title : `${title}, ${l.length} trip${l.length === 1 ? "" : "s"}` };
          }
          return { x: `${x} (${l.length})`, title: `${x}, ${l.length} trips`, ...cols(l) };
        })
      : Array.from({ length: todayOnly ? daysIn(comparisonStart, t) : 31 }, (_, i) => {
          const l = comparisonRows.filter((r) => Number(r.date.slice(8)) === i + 1);
          const date = todayOnly ? addDays(comparisonStart, i) : undefined;
          const unavailable = !!date && (date < first || date > latest);
          const label = date ? short(date) : `Day ${i + 1}`;
          return { x: String(i + 1), unavailable,
            title: unavailable ? label : `${label}, ${l.length} trip${l.length === 1 ? "" : "s"}`, ...cols(l) };
        });

  const payTot = table.total.byPay;
  const desks = new Map<string, number>();
  for (const r of list) desks.set(r.by, (desks.get(r.by) ?? 0) + r.amount);

  const pick = (q: Quick) => {
    setQuick(q);
    const [a, b] = quickRange(q, first, latest);
    setFrom(a);
    setTo(b);
  };
  const excel = `/api/travel?${new URLSearchParams({ from: f, to: t, ...(by ? { by } : {}), ...(role ? { role } : {}), ...(mode ? { mode } : {}), ...(pay ? { pay } : {}), ...(city ? { city } : {}) })}`;
  const QUICK: [Quick, string][] = [["day", "Latest day"], ["7", "Last 7 days"], ["month", "This month"], ["lastmonth", "Last month"], ["all", "All time"]];

  // The report as a JPG image, as it looks on screen (links and download buttons left out).
  async function downloadJpg() {
    if (!shotRef.current || shooting) return;
    setShooting(true);
    try {
      const { toJpeg } = await import("html-to-image");
      const url = await toJpeg(shotRef.current, {
        quality: 0.92,
        pixelRatio: 2,
        backgroundColor: getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim(),
        // The report box is centred with auto margins; in the image that shifts it off the right edge.
        style: { margin: "0" },
        filter: (n) => !(n instanceof HTMLElement && n.dataset.noshot !== undefined),
      });
      const a = document.createElement("a");
      a.href = url;
      a.download = `travel-report-${f === t ? f : `${f}-to-${t}`}${role ? `-${role}` : ""}${mode ? `-${mode}` : ""}${pay ? `-${pay}` : ""}${city ? `-${city.replace(/[^A-Za-z0-9]+/g, "-")}` : ""}.jpg`;
      a.click();
    } catch (e) {
      alert(`Could not make the image: ${(e as Error).message}`);
    } finally {
      setShooting(false);
    }
  }

  return (
    <div className={s.root}>
      <div className={s.wrap} ref={shotRef}>
        <p className={s.links} data-noshot>
          <Link href="/">← Home</Link>
          {fullAccess && <Link href="/travel/log">Old booking log</Link>}
        </p>
        <header className={s.header}>
          <div className={s.logo}>
            <span className={s.logoMark}>W</span>
            <div>
              <span className={s.logoName}>Instawork</span>
              <span className={s.logoTag}>WORK. MADE SIMPLE.</span>
            </div>
          </div>
          <div className={s.title}>
            <h1>TRAVEL EXPENSE ANALYTICS REPORT</h1>
            <span className={s.pill}>{f === t ? long(f) : `${long(f)} – ${long(t)}`}</span>
          </div>
          {error ? (
            <span className={s.syncErr} title={error}>
              Sheet not reachable · showing the last copy
            </span>
          ) : (
            <span className={s.sync}>
              ● Live from Google Sheet · read {new Date(readAt).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}
            </span>
          )}
        </header>

        <div className={s.controls}>
          <label className={s.field}>
            From
            <input className={s.input} type="date" value={f} min={first} max={latest} onChange={(e) => { setQuick(""); setFrom(e.target.value || latest); setTo(t); }} />
          </label>
          <label className={s.field}>
            To
            <input className={s.input} type="date" value={t} min={first} max={latest} onChange={(e) => { setQuick(""); setTo(e.target.value || latest); setFrom(f); }} />
          </label>
          {QUICK.map(([q, l]) => (
            <button key={q} type="button" className={quick === q ? s.quickOn : s.quick} onClick={() => pick(q)}>
              {l}
            </button>
          ))}
          <label className={s.field}>
            Booked by
            <select className={s.input} value={by} onChange={(e) => setBy(e.target.value)}>
              <option value="">Everyone</option>
              {bookers.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>
          <label className={s.field}>
            Role
            <select className={s.input} value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="">Everyone</option>
              {ROLE_FILTERS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className={s.field}>
            City
            <select className={s.input} style={{ maxWidth: 200 }} value={city} onChange={(e) => setCity(e.target.value)}>
              <option value="">All</option>
              {(city && !cities.includes(city) ? [city, ...cities] : cities).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className={s.field}>
            Mode of transport
            <select className={s.input} value={mode} onChange={(e) => setMode(isKind(e.target.value) ? e.target.value : "")}>
              <option value="">All</option>
              {KINDS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className={s.field}>
            Payment method
            <select className={s.input} value={pay} onChange={(e) => setPay(isPay(e.target.value) ? e.target.value : "")}>
              <option value="">All</option>
              {PAY_FILTERS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          {fullAccess && <>
            <a className={s.download} href={excel} data-noshot>
              Download Excel
            </a>
            <button type="button" className={s.download} style={{ marginLeft: 8, border: 0, cursor: "pointer" }} onClick={downloadJpg} disabled={shooting} data-noshot>
              {shooting ? "Making image…" : "Download JPG"}
            </button>
          </>}
        </div>

        {undated.length > 0 && (
          <p className={`${s.compare} ${s.same}`} style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
            {undated.length} row{undated.length === 1 ? " has" : "s have"} an amount but no date in the sheet, so {undated.length === 1 ? "it is" : "they are"} not counted (SL No {undated.join(", ")}). Add the date in the sheet to include {undated.length === 1 ? "it" : "them"}.
          </p>
        )}

        <div className={s.kpis}>
          {[
            ["Total trips", `${list.length} Trip${list.length === 1 ? "" : "s"}`, days === 1 ? "Single-Day Report" : `${days}-Day Report`],
            ["Total spend", rs(total), `Top Sector: ${table.lines[0]?.sector ?? "—"}`],
            ["Avg. spend / trip", rs(list.length ? total / list.length : 0), `Daily Avg: ${rs(total / days)}/day`],
            [`Prior window · ${priorLabel}`, rs(prior), "Equal-length preceding window"],
          ].map(([h, b, sm]) => (
            <div key={h} className={s.card}>
              <h2 className={s.h3}>{h}</h2>
              <div className={s.big}>{b}</div>
              <span className={s.small}>{sm}</span>
            </div>
          ))}
        </div>

        <div className={`${s.compare} ${diff < 0 ? s.down : diff > 0 ? s.up : s.same}`}>
          <span>Period-over-period comparison</span>
          <span className={s.mono}>
            {!prior
              ? "No spend in the prior window"
              : `${diff < 0 ? "↓" : diff > 0 ? "↑" : "="} ${rs(Math.abs(diff))} | ${pct.toFixed(2)}% ${diff < 0 ? "lower" : "higher"} than ${priorLabel}`}
          </span>
        </div>

        <div className={s.row2}>
          <div className={s.card}>
            <div className={s.head}>
              <h2 className={s.h3}>Mode of transport split</h2>
              <span className={s.tag}>Selected range</span>
            </div>
            <div className={s.donutBox}>
              <div className={s.donut} style={{ background: total ? `conic-gradient(${stops.join(",")})` : "var(--soft-bg)" }}>
                <div className={s.donutHole}>
                  <span>Total spend</span>
                  <b>{rs(total)}</b>
                </div>
              </div>
              <div>
                {KINDS.map(([k, l]) => (
                  <div key={k} className={s.legendItem}>
                    <i className={s.swatch} style={{ background: COLOR[k] }} />
                    {l}: {tag(amt(k))} ({share(amt(k)).toFixed(1)}%)
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className={s.card}>
            <h2 className={s.h3}>Expense breakdown</h2>
            {([["Flight", amt("flight")], ["Cab", amt("cab")], ["Hotel / Stay", amt("stay") + amt("airbnb") + amt("baggage")]] as const).map(([l, v]) => (
              <div key={l} className={s.deskLine}>
                <strong>{l}</strong>
                <span className={s.mono}>
                  {rs(v)} ({share(v).toFixed(1)}%)
                </span>
              </div>
            ))}
          </div>
          <div className={s.card}>
            <h2 className={s.h3}>Payment method split</h2>
            {([["MMT Wallet", payTot.wallet], ["Card", payTot.card], ["Other", payTot.other]] as const).map(([l, v]) => (
              <div key={l} className={s.deskLine}>
                <strong>{l}</strong>
                <span className={s.mono}>
                  {rs(v)} ({share(v).toFixed(1)}%)
                </span>
              </div>
            ))}
          </div>
          <div className={s.card}>
            <h2 className={s.h3}>Booking desk split</h2>
            {desks.size ? (
              [...desks.entries()]
                .sort((a, b) => b[1] - a[1])
                .map(([k, v]) => (
                  <div key={k} className={s.deskLine}>
                    <strong>{k}</strong>
                    <span className={s.mono}>
                      {rs(v)} ({share(v).toFixed(1)}%)
                    </span>
                  </div>
                ))
            ) : (
              <p className={s.empty}>No bookings in this range.</p>
            )}
          </div>
        </div>

        <div className={`${s.card} ${s.full}`}>
          <div className={s.head}>
            <div>
              <h2 className={s.h3}>{view1 === "trend" ? `Weekly trend · ${selectedWeek.range}` :
                view1 === "daily" ? "Selected range — day-by-day spend" : "Selected range — weekly spend"}</h2>
              {view1 === "trend" && <p className={s.sub}>{selectedWeek.summary} · D = {short(reference)} IST</p>}
            </div>
            <Toggle value={view1} options={[["trend", "Weekly Trend"], ["daily", "Daily Trend"], ["weekly", "Weekly Comparison"]]} onChange={setView1} />
          </div>
          <Keys />
          <Stacked data={chart1} sharedMax={sharedMax} />
        </div>

        <div className={`${s.card} ${s.full}`}>
          <div className={s.head}>
            <div>
              <h2 className={s.h3}>{view2 === "weeks" ? `Weekly spend · ${rangeLabel(addDays(reference, -28), addDays(reference, -1))}` :
                view2 === "previous" ? `Previous week trend · ${previousWeek.range}` :
                  view2 === "week" ? `Spend by weekday · ${rangeLabel(comparisonStart, t)}` :
                  `Spend by day of month · ${rangeLabel(comparisonStart, t)}`}</h2>
              <p className={s.sub}>
                {view2 === "weeks" ? "Week 4 is the most recent week." :
                  view2 === "previous" ? `${previousWeek.summary} · D = ${short(reference)} IST` : view2 === "week"
                  ? todayOnly ? "Today and the previous six days (IST), shown Monday to Sunday." : "Spend and trip count by weekday in the selected range."
                  : todayOnly ? "Daily spend from the 1st through today (IST)." : "Spend and trip count by day of month in the selected range."}
              </p>
            </div>
            <Toggle value={view2} options={[["weeks", "Weekly Trend"], ["previous", "Previous Week"], ["week", "By Weekday"], ["month", "By Day of Month"]]} onChange={setView2} />
          </div>
          {view2 === "weeks" ? <WeeklySpend data={chart2} /> : <>
            <Keys />
            <Stacked data={chart2} sharedMax={sharedMax} />
          </>}
        </div>

        <div className={`${s.card} ${s.full} ${s.tableBox}`}>
          <table className={s.table}>
            <thead>
              <tr>
                <th className={s.thFirst}>City / Sector</th>
                {KINDS.map(([k, l]) => (
                  <th key={k} className={s.th}>
                    {l} (₹)
                  </th>
                ))}
                <th className={s.th}>Total Spend (₹)</th>
                <th className={s.th}>Entries</th>
                <th className={s.th}>MMT Wallet (₹)</th>
                <th className={s.th}>Card (₹)</th>
                <th className={s.thLast}>Other (₹)</th>
              </tr>
            </thead>
            <tbody>
              {table.lines.length ? (
                table.lines.map((l, i) => <SectorRow key={l.sector} line={l} zebra={i % 2 === 1} />)
              ) : (
                <tr>
                  <td colSpan={11} className={s.empty}>
                    No bookings in this range.
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <SectorRow line={table.total} total />
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}
