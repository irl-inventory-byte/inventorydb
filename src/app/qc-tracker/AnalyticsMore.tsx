import EquipmentTable, {type EquipmentDay} from "./EquipmentTable";
import TimeColumns, {minuteSeconds} from "./TimeColumns";
import c from "./cycle-times.module.css";
import {
  KIT_PER_RIG, LATE_FO_GRACE_MIN, isLateFo, kitCounts, measuredStart, minutesBetween, rigList,
} from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";
import { formatIst, istDay } from "@/lib/time";
import s from "./tracker.module.css";

/** Slower than these counts as "not following the process". */
export const SLOW = { handoverToIssued: 30, foWait: 30, preCheck: 15 };

const t = (v: string) => (v ? Date.parse(v) : NaN);
const time = (v: string) => (v ? formatIst(v) : "—");
const gap = (a: string, b: string) => (a && b ? minutesBetween(a, b) : NaN);
const ok = (v: number) => Number.isFinite(v) && v >= 0;
const avg = (vals: number[]) => {
  const v = vals.filter(ok);
  return v.length ? Math.round(v.reduce((n, x) => n + x, 0) / v.length) : null;
};
const mins = (v: number | null) => (v === null ? "—" : `${v} min`);
const IST_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false });
const TEAM_TONE: Record<string, string> = { FO: s.red, Ops: s.blue, QC: s.green, IM: s.amber };

type Violation = { at: string; team: string; person: string; what: string; fo: string };

function violationsOf(live: QcBooking[]): Violation[] {
  const out: Violation[] = [];
  for (const b of live) {
    const day = b.report_at;
    if (b.late_booking === "yes") out.push({ at: day, team: "Ops", person: b.created_by_name || "—", what: "Booked after the Ops deadline (late allocation)", fo: b.fo_name });
    if (isLateFo(b)) out.push({ at: day, team: "FO", person: b.fo_name, what: `Reported ${Math.round(minutesBetween(b.report_at, b.reported_at))} min late (Ops: ${b.created_by_name || "—"})`, fo: b.fo_name });
    const qcLate = gap(b.report_at, b.ready_at);
    if (qcLate > 0) out.push({ at: day, team: "QC", person: b.ready_by || b.prep_by || "—", what: `Rigs ready ${Math.round(qcLate)} min after the FO reporting time`, fo: b.fo_name });
    const hi = gap(measuredStart(b), b.issued_at);
    if (hi > SLOW.handoverToIssued) out.push({ at: day, team: "IM", person: b.issued_by || b.hand_by || "—", what: `Handover to issue took ${Math.round(hi)} min`, fo: b.fo_name });
    const wait = gap(b.reported_at, b.issued_at);
    if (wait > SLOW.foWait) out.push({ at: day, team: "IM", person: b.issued_by || b.hand_by || "—", what: `FO waited ${Math.round(wait)} min from reporting to issue`, fo: b.fo_name });
    const pre = gap(b.issued_at, b.exit_at);
    if (pre > SLOW.preCheck) out.push({ at: day, team: "IM", person: b.exit_by || b.issued_by || "—", what: `FO pre-check took ${Math.round(pre)} min`, fo: b.fo_name });
  }
  return out.sort((a, c) => t(c.at) - t(a.at));
}

const mostOf = (list: string[]) => {
  const m = new Map<string, number>();
  for (const v of list) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m].sort((a, c) => c[1] - a[1])[0]?.[0] ?? "—";
};

function Section({ title, note, children, scroll = true }: { title: string; note?: React.ReactNode; children: React.ReactNode; scroll?: boolean }) {
  return (
    <>
      <h2 className={s.secHead}>{title}</h2>
      {note && <p className={`${s.muted} ${s.small}`}>{note}</p>}
      <div className={`${s.tableWrap} ${scroll ? s.scrollBox : ""}`}>
        <table className={`${s.table} ${s.recTable}`}>{children}</table>
      </div>
    </>
  );
}
const Empty = ({ cols, text = "Nothing for these filters." }: { cols: number; text?: string }) => (
  <tr><td colSpan={cols} className={s.muted}>{text}</td></tr>
);

/** The detailed Analytics sections, all worked out from the filtered, non-cancelled bookings. */
export default function AnalyticsMore({ live, team, keep, equipmentRows = live }: {
  equipmentRows?: QcBooking[];
  live: QcBooking[]; team: string; keep: Record<string, string>;
}) {
  // Repeat late FOs: late rate in the selected dates.
  const byFo = new Map<string, QcBooking[]>();
  for (const b of live) byFo.set(b.fo_id || b.fo_name, [...(byFo.get(b.fo_id || b.fo_name) ?? []), b]);
  const repeat = [...byFo.values()]
    .map((list) => {
      const late = list.filter(isLateFo);
      const delays = late.map((b) => minutesBetween(b.report_at, b.reported_at));
      return {
        name: list[0].fo_name, ops: mostOf(list.map((b) => b.created_by_name)), gigs: list.length, late: late.length,
        rate: Math.round((late.length / list.length) * 100), avg: avg(delays), worst: delays.length ? Math.round(Math.max(...delays)) : null,
      };
    })
    .filter((r) => r.late > 0)
    .sort((a, c) => c.late - a.late || c.rate - a.rate);

  // Who is not following the process.
  const allV = violationsOf(live);
  const vShown = team ? allV.filter((v) => v.team === team) : allV;
  const vCount = new Map<string, number>();
  for (const v of allV) if (v.team !== "FO") vCount.set(`${v.team}|${v.person}`, (vCount.get(`${v.team}|${v.person}`) ?? 0) + 1);
  const most = [...vCount].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k, n]) => `${k.replace("|", " ")} (${n})`).join(", ");

  // By person (Ops, QC, IM).
  const people = new Map<string, { team: string; person: string; list: QcBooking[] }>();
  const add = (team: string, person: string, b: QcBooking) => {
    if (!person) return;
    const k = `${team}|${person}`;
    const p = people.get(k) ?? { team, person, list: [] };
    p.list.push(b);
    people.set(k, p);
  };
  for (const b of live) {
    add("Ops", b.created_by_name, b);
    if (b.ready_at) add("QC", b.ready_by || b.prep_by, b);
    if (b.issued_at) add("IM", b.issued_by || b.hand_by, b);
  }
  const personRows = [...people.values()]
    .map((p) => ({
      ...p,
      cycles: p.list.length,
      avgText:
        p.team === "Ops" ? `Late allocations: ${p.list.filter((b) => b.late_booking === "yes").length}`
          : p.team === "QC" ? `Avg prep time: ${mins(avg(p.list.map((b) => gap(b.prep_at, b.ready_at))))}`
            : `Avg pickup time: ${mins(avg(p.list.map((b) => gap(b.reported_at, measuredStart(b)))))}`,
      violations: vCount.get(`${p.team}|${p.person}`) ?? 0,
    }))
    .sort((a, c) => c.violations - a.violations || c.cycles - a.cycles);

  // Peak hours: by the hour the FO reported, average wait reported → issued.
  const hours = new Map<string, number[]>();
  for (const b of live) {
    if (!Number.isFinite(t(b.reported_at))) continue;
    const h = IST_HOUR.format(new Date(t(b.reported_at))).replace("24", "00");
    const samples = hours.get(h) ?? [];
    samples.push(gap(b.reported_at, b.issued_at));
    hours.set(h, samples);
  }
  const peak = [...hours].sort(([a], [b]) => a.localeCompare(b)).map(([h, waits]) => {
    const valid = waits.filter(ok);
    return {
      label: `${h}:00`, detail: `${valid.length}/${waits.length} timed`,
      value: valid.length ? valid.reduce((sum, v) => sum + v, 0) / valid.length : null,
    };
  });

  // Late allocations (after the Ops deadline).
  const lateAlloc = live.filter((b) => b.late_booking === "yes").sort((a, c) => t(c.created_at) - t(a.created_at));
  const byOps = new Map<string, { total: number; late: number }>();
  for (const b of live) {
    const o = byOps.get(b.created_by_name || "—") ?? { total: 0, late: 0 };
    o.total++;
    if (b.late_booking === "yes") o.late++;
    byOps.set(b.created_by_name || "—", o);
  }
  const opsRows = [...byOps].filter(([, o]) => o.late > 0).sort((a, c) => c[1].late - a[1].late);

  // IM times.
  const hiVals = live.map((b) => gap(measuredStart(b), b.issued_at)).filter(ok);
  const icVals = live.map((b) => gap(b.issued_at, b.exit_at)).filter(ok);
  // Keep fractional minutes until display so individual waits aren't rounded before averaging.
  const mean = (v: number[]) => v.length ? v.reduce((sum, n) => sum + n, 0) / v.length : null;
  const stat = (v: number[]) => ({ avg: mean(v), min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null, n: v.length });
  const imMetrics: [string, ReturnType<typeof stat>][] = [
    ["Handover starts → Assets issued to FO", stat(hiVals)],
    ["Assets issued to FO → FO clear out", stat(icVals)],
  ];
  const imPeople = new Map<string, { hi: number[]; ic: number[] }>();
  const imAdd = (name: string, k: "hi" | "ic", v: number) => {
    if (!name || !ok(v)) return;
    const p = imPeople.get(name) ?? { hi: [], ic: [] };
    p[k].push(v);
    imPeople.set(name, p);
  };
  for (const b of live) {
    imAdd(b.issued_by || b.hand_by, "hi", gap(measuredStart(b), b.issued_at));
    imAdd(b.exit_by, "ic", gap(b.issued_at, b.exit_at));
  }
  const imRows = [...imPeople].sort((a, c) => c[1].hi.length + c[1].ic.length - a[1].hi.length - a[1].ic.length);
  const tickets = live
    .filter((b) => b.issued_at)
    .map((b) => {
      const hi = gap(measuredStart(b), b.issued_at), ic = gap(b.issued_at, b.exit_at);
      return { b, hi: ok(hi) ? hi : null, ic: ok(ic) ? ic : null };
    })
    .sort((a, c) => (c.hi ?? -1) - (a.hi ?? -1));

  // Equipment: planned (booked) vs issued.
  // Aggregate before sending to the browser so equipment can use its own date range.
  const days: Record<string, EquipmentDay> = {};
  for (const b of equipmentRows) {
    const at = t(b.report_at);
    if (!Number.isFinite(at) || b.cancel_at) continue;
    const counts = [Number(b.rigs) || 0, ...kitCounts(b)];
    const day = days[istDay(at)] ??= {planned:counts.map(()=>0), issued:counts.map(()=>0)};
    counts.forEach((count,i) => {
      day.planned[i] += count;
      if (b.issued_at) day.issued[i] += i === 0 ? rigList(b).length || count : count;
    });
  }

  return (
    <>
      <Section title="Repeat late FOs (late rate in the selected dates)">
        <thead><tr><th>FO</th><th>Ops in-charge</th><th>Gigs</th><th>Late gigs</th><th>Late rate</th><th>Avg delay</th><th>Worst</th></tr></thead>
        <tbody>
          {!repeat.length && <Empty cols={7} text="No late FOs in these dates." />}
          {repeat.map((r) => (
            <tr key={r.name + r.ops}>
              <td><b>{r.name}</b></td><td>{r.ops}</td><td>{r.gigs}</td><td>{r.late}</td>
              <td><span className={`${s.chip} ${r.rate >= 50 ? s.red : s.amber}`}>{r.rate}%</span></td>
              <td>{mins(r.avg)}</td><td>{mins(r.worst)}</td>
            </tr>
          ))}
        </tbody>
      </Section>

      <h2 className={s.secHead}>Who is not following the process</h2>
      <form method="get" className={s.row} style={{ alignItems: "flex-end" }}>
        {Object.entries(keep).filter(([, v]) => v).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <label className={s.field}>Team
          <select name="team" defaultValue={team} className={s.input}>
            <option value="">All</option>
            {["FO", "Ops", "QC", "IM"].map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </label>
        <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Show</button>
      </form>
      <p className={`${s.muted} ${s.small}`}>
        {vShown.length} violation(s){most ? `. Most: ${most}` : ""}. Counted: FO late beyond {LATE_FO_GRACE_MIN} min grace, rigs ready after the reporting time,
        handover to issue over {SLOW.handoverToIssued} min, FO wait over {SLOW.foWait} min, pre-check over {SLOW.preCheck} min, late allocation.
      </p>
      <div className={`${s.tableWrap} ${s.scrollBox}`}>
        <table className={`${s.table} ${s.recTable}`}>
          <thead><tr><th>Date</th><th>Team</th><th>Person</th><th>What went wrong</th><th>FO</th></tr></thead>
          <tbody>
            {!vShown.length && <Empty cols={5} text="Everyone followed the process." />}
            {vShown.slice(0, 500).map((v, i) => (
              <tr key={i}>
                <td>{istDay(t(v.at))}</td>
                <td><span className={`${s.chip} ${TEAM_TONE[v.team]}`}>{v.team}</span></td>
                <td>{v.person}</td><td>{v.what}</td><td>{v.fo}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Section title="By person">
        <thead><tr><th>Team</th><th>Person</th><th>Cycles</th><th>Avg / role</th><th>Violations</th></tr></thead>
        <tbody>
          {!personRows.length && <Empty cols={5} />}
          {personRows.map((p) => (
            <tr key={p.team + p.person}>
              <td><span className={`${s.chip} ${TEAM_TONE[p.team]}`}>{p.team}</span></td>
              <td><b>{p.person}</b></td><td>{p.cycles}</td><td>{p.avgText}</td>
              <td>{p.violations ? <span className={`${s.chip} ${s.red}`}>{p.violations}</span> : 0}</td>
            </tr>
          ))}
        </tbody>
      </Section>

      <section className={c.chartBox}>
        <h3>Peak hours · Average FO wait</h3>
        <p className={s.muted}>FO report to asset issue, grouped by arrival hour (IST). Counts show timed tickets out of all arrivals.</p>
        {peak.length ? <TimeColumns showSeconds title="Average FO wait by arrival hour" points={peak} /> : <p className={s.muted}>No arrivals for these filters.</p>}
      </section>

      <Section title="Late allocations (after the Ops deadline)" note={`${lateAlloc.length} late allocation(s) in the selected dates.`}>
        <thead><tr><th>Ops person</th><th>Late allocations</th><th>Total allocations</th><th>Late %</th></tr></thead>
        <tbody>
          {!opsRows.length && <Empty cols={4} text="No late allocations." />}
          {opsRows.map(([name, o]) => (
            <tr key={name}>
              <td><b>{name}</b></td><td><span className={`${s.chip} ${s.red}`}>{o.late}</span></td><td>{o.total}</td>
              <td>{Math.round((o.late / o.total) * 100)}%</td>
            </tr>
          ))}
        </tbody>
      </Section>
      {lateAlloc.length > 0 && (
        <div className={`${s.tableWrap} ${s.scrollBox}`}>
          <table className={`${s.table} ${s.recTable}`}>
            <thead><tr><th>Date</th><th>Ops person</th><th>FO</th><th>Allocated at</th><th>Flag</th></tr></thead>
            <tbody>
              {lateAlloc.slice(0, 500).map((b) => (
                <tr key={b.booking_id}>
                  <td>{istDay(t(b.report_at))}</td><td>{b.created_by_name || "—"}</td><td><b>{b.fo_name}</b></td>
                  <td>{time(b.created_at)}</td><td><span className={`${s.chip} ${s.red}`}>Late allocation</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Section title="IM time analysis" note="Handover time starts when IM opens Assets handover. Tickets without a separate start time are excluded from this metric." scroll={false}>
        <thead><tr><th>Metric</th><th>Average</th><th>Fastest</th><th>Slowest</th><th>Tickets</th></tr></thead>
        <tbody>
          {imMetrics.map(([label, m]) => (
            <tr key={label}><td>{label}</td><td>{minuteSeconds(m.avg)}</td><td>{minuteSeconds(m.min)}</td><td>{minuteSeconds(m.max)}</td><td>{m.n}</td></tr>
          ))}
        </tbody>
      </Section>

      <Section title="By IM person" note="Issue time is credited to the person who issued; exit time to the person who recorded FO clear out. Numbers in brackets are ticket counts.">
        <thead><tr><th>IM person</th><th>Avg handover → issued</th><th>Avg issued → FO clear out</th></tr></thead>
        <tbody>
          {!imRows.length && <Empty cols={3} />}
          {imRows.map(([name, p]) => (
            <tr key={name}>
              <td><b>{name}</b></td>
              <td>{p.hi.length ? `${minuteSeconds(mean(p.hi))} (${p.hi.length})` : "—"}</td>
              <td>{p.ic.length ? `${minuteSeconds(mean(p.ic))} (${p.ic.length})` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </Section>

      <Section title="IM times by ticket" note="Slowest handover first.">
        <thead><tr><th>Date</th><th>FO</th><th>Handover started</th><th>Assets issued</th><th>Handover → issued</th><th>FO clear out</th><th>Issued → FO clear out</th></tr></thead>
        <tbody>
          {!tickets.length && <Empty cols={7} />}
          {tickets.slice(0, 500).map(({ b, hi, ic }) => (
            <tr key={b.booking_id}>
              <td>{istDay(t(b.report_at))}</td><td><b>{b.fo_name}</b></td><td>{time(measuredStart(b))}</td><td>{time(b.issued_at)}</td>
              <td>{minuteSeconds(hi)}</td><td>{time(b.exit_at)}</td><td>{minuteSeconds(ic)}</td>
            </tr>
          ))}
        </tbody>
      </Section>

      <EquipmentTable key={JSON.stringify(keep)} days={days} names={["Rigs", ...KIT_PER_RIG.map(k=>k.name)]}
        from={keep.from || ""} to={keep.to || ""} />
    </>
  );
}
