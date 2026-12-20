import { Fragment } from "react";
import {
  KIT_PER_RIG, LATE_FO_GRACE_MIN, STAGE_LABEL, STAGE_TONE, isLateFo, kitCounts, minutesBetween, rigList, stageOf,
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
    const hi = gap(b.hand_at, b.issued_at);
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
export default function AnalyticsMore({ live, team, keep, now }: {
  live: QcBooking[]; team: string; keep: Record<string, string>; now: number;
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
            : `Avg pickup time: ${mins(avg(p.list.map((b) => gap(b.reported_at, b.hand_at))))}`,
      violations: vCount.get(`${p.team}|${p.person}`) ?? 0,
    }))
    .sort((a, c) => c.violations - a.violations || c.cycles - a.cycles);

  // Peak hours: by the hour the FO reported, average wait reported → issued.
  const hours = new Map<string, number[]>();
  for (const b of live) {
    if (!b.reported_at) continue;
    const h = IST_HOUR.format(new Date(t(b.reported_at))).replace("24", "00");
    hours.set(h, [...(hours.get(h) ?? []), gap(b.reported_at, b.issued_at)]);
  }
  const peak = [...hours].sort((a, c) => a[0].localeCompare(c[0])).map(([h, w]) => ({ h, fos: w.length, wait: avg(w) }));
  const maxWait = Math.max(1, ...peak.map((p) => p.wait ?? 0));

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
  const hiVals = live.map((b) => gap(b.hand_at, b.issued_at)).filter(ok);
  const icVals = live.map((b) => gap(b.issued_at, b.exit_at)).filter(ok);
  const stat = (v: number[]) => ({ avg: avg(v), min: v.length ? Math.round(Math.min(...v)) : null, max: v.length ? Math.round(Math.max(...v)) : null, n: v.length });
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
    imAdd(b.issued_by || b.hand_by, "hi", gap(b.hand_at, b.issued_at));
    imAdd(b.exit_by, "ic", gap(b.issued_at, b.exit_at));
  }
  const imRows = [...imPeople].sort((a, c) => c[1].hi.length + c[1].ic.length - a[1].hi.length - a[1].ic.length);
  const tickets = live
    .filter((b) => b.hand_at && b.issued_at)
    .map((b) => ({ b, hi: Math.round(gap(b.hand_at, b.issued_at)), ic: b.exit_at ? Math.round(gap(b.issued_at, b.exit_at)) : null }))
    .sort((a, c) => c.hi - a.hi);

  // Equipment: planned (booked) vs issued.
  const issued = live.filter((b) => b.issued_at);
  const equipment: [string, number, number][] = [
    ["Rigs", live.reduce((n, b) => n + (Number(b.rigs) || 0), 0), issued.reduce((n, b) => n + (rigList(b).length || Number(b.rigs) || 0), 0)],
    ...KIT_PER_RIG.map((k, i): [string, number, number] => [
      k.name,
      live.reduce((n, b) => n + kitCounts(b)[i], 0),
      issued.reduce((n, b) => n + kitCounts(b)[i], 0),
    ]),
  ];

  // Rigs by IC number (from issued bookings).
  const rigs = new Map<string, QcBooking[]>();
  for (const b of issued) for (const id of rigList(b)) {
    const k = id.trim().toUpperCase();
    rigs.set(k, [...(rigs.get(k) ?? []), b]);
  }
  const rigRows = [...rigs]
    .map(([id, list]) => ({ id, n: list.length, last: list.reduce((x, y) => (t(y.issued_at) > t(x.issued_at) ? y : x)) }))
    .sort((a, c) => c.n - a.n || a.id.localeCompare(c.id));
  const rigIssues = rigRows.reduce((n, r) => n + r.n, 0);

  const stageChip = (b: QcBooking) => {
    const st = stageOf(b, now);
    return <span className={`${s.chip} ${s[STAGE_TONE[st]]}`}>{STAGE_LABEL[st]}</span>;
  };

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

      <Section title="Peak hours (average FO wait, reported to issued)">
        <thead><tr><th>Hour</th><th>FOs</th><th>Avg wait</th><th style={{ width: "45%" }} aria-label="Bar" /></tr></thead>
        <tbody>
          {!peak.length && <Empty cols={4} />}
          {peak.map((p) => (
            <tr key={p.h}>
              <td>{p.h}:00</td><td>{p.fos}</td><td>{mins(p.wait)}</td>
              <td><div className={s.bar}><span style={{ width: `${((p.wait ?? 0) / maxWait) * 100}%` }} /></div></td>
            </tr>
          ))}
        </tbody>
      </Section>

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

      <Section title="IM time analysis" scroll={false}>
        <thead><tr><th>Metric</th><th>Average</th><th>Fastest</th><th>Slowest</th><th>Tickets</th></tr></thead>
        <tbody>
          {imMetrics.map(([label, m]) => (
            <tr key={label}><td>{label}</td><td>{mins(m.avg)}</td><td>{mins(m.min)}</td><td>{mins(m.max)}</td><td>{m.n}</td></tr>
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
              <td>{p.hi.length ? `${avg(p.hi)} min (${p.hi.length})` : "—"}</td>
              <td>{p.ic.length ? `${avg(p.ic)} min (${p.ic.length})` : "—"}</td>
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
              <td>{istDay(t(b.report_at))}</td><td><b>{b.fo_name}</b></td><td>{time(b.hand_at)}</td><td>{time(b.issued_at)}</td>
              <td>{hi} min</td><td>{time(b.exit_at)}</td><td>{ic === null ? "—" : `${ic} min`}</td>
            </tr>
          ))}
        </tbody>
      </Section>

      <Section title="Equipment (selected dates)" note="Planned = booked; issued = on bookings where the assets were issued.">
        <thead><tr><th>Item</th><th>Planned</th><th>Issued</th></tr></thead>
        <tbody>
          {equipment.map(([name, planned, given]) => (
            <tr key={name}><td>{name}</td><td>{planned}</td><td>{given}</td></tr>
          ))}
        </tbody>
      </Section>

      <Section title="Rigs by IC number" note={`${rigRows.length} different rigs used, ${rigIssues} rig issues in the selected dates. IC numbers are entered by QC.`}>
        <thead><tr><th>IC number</th><th>Times issued</th><th>Last FO</th><th>Prepared by</th><th>Last date</th><th>Last stage</th></tr></thead>
        <tbody>
          {!rigRows.length && <Empty cols={6} />}
          {rigRows.slice(0, 500).map((r) => (
            <Fragment key={r.id}>
              <tr>
                <td><b>{r.id}</b></td><td>{r.n}</td><td>{r.last.fo_name}</td><td>{r.last.ready_by || r.last.prep_by || "—"}</td>
                <td>{istDay(t(r.last.issued_at))}</td><td>{stageChip(r.last)}</td>
              </tr>
            </Fragment>
          ))}
        </tbody>
      </Section>
    </>
  );
}
