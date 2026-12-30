import {analyticsDetails, analyticsTeams, SLOW} from "./analytics-data";
export {SLOW} from "./analytics-data";
import EquipmentTable from "./EquipmentTable";
import HourlyWaitLine, {minuteSeconds} from "./TimeColumns";
import c from "./cycle-times.module.css";
import {
  KIT_PER_RIG, LATE_FO_GRACE_MIN, measuredStart,
} from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";
import { formatIst, istDay } from "@/lib/time";
import s from "./tracker.module.css";

const t = (v: string) => (v ? Date.parse(v) : NaN);
const time = (v: string) => (v ? formatIst(v) : '—');
const TEAM_TONE: Record<string, string> = { FO: s.red, Ops: s.blue, QC: s.green, IM: s.amber };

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
  const {repeat,vShown,most,peak,lateAlloc,opsRows,imMetrics,imRows,mean,tickets,days} = analyticsDetails(live,team,equipmentRows);

  return (
    <>
      <Section title="Repeat late FOs (late rate in the selected dates)">
        <thead><tr><th>FO</th><th>Ops in-charge</th><th>Rigs</th><th>Late rigs</th><th>Late rate</th><th>Avg delay</th><th>Worst</th></tr></thead>
        <tbody>
          {!repeat.length && <Empty cols={7} text="No late FOs in these dates." />}
          {repeat.map((r) => (
            <tr key={r.name + r.ops}>
              <td><b>{r.name}</b></td><td>{r.ops}</td><td>{r.rigs}</td><td>{r.lateRigs}</td>
              <td>{r.rate === null ? "—" : <span className={`${s.chip} ${r.rate >= 50 ? s.red : s.amber}`}>{r.rate}%</span>}</td>
              <td>{minuteSeconds(r.avg)}</td><td>{minuteSeconds(r.worst)}</td>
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
            {analyticsTeams.map((x) => <option key={x} value={x}>{x}</option>)}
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

      <section className={c.chartBox}>
        <h3>Peak hours · Average FO wait</h3>
        <p className={s.muted}>Time from FO arrival to asset issue, grouped by arrival hour (IST).</p>
        {peak.length ? <HourlyWaitLine title="Average FO wait by arrival hour" points={peak} /> : <p className={s.muted}>No arrivals for these filters.</p>}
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
