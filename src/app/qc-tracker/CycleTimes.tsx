"use client";

import { minuteSeconds as duration } from "./TimeColumns";
import { useState } from "react";
import { Icon } from "../dashboard/icons";
import type { cycleTimes } from "./cycle-times";
import s from "./tracker.module.css";
import c from "./cycle-times.module.css";

type Data = ReturnType<typeof cycleTimes>;

const stages = [
  ["lead", "Booking lead", "Booking created → scheduled FO report", "Ops", "blue"],
  ["wait", "Rig preparation", "FO arrived → rigs ready (zero if already ready)", "QC / IM", "green"],
  ["prep", "FO waiting for rigs", "Preparation started → rigs ready", "QC / IM", "green"],
  ["pickup", "Wait for handover", "FO arrived → handover started", "IM", "amber"],
  ["issue", "Asset issue", "Handover started → assets issued", "IM", "amber"],
  ["clear", "FO clear out", "Assets issued → FO cleared out", "IM", "amber"],
] as const;

export function StageTable({ data, all }: { data: Data; all: boolean }) {
  return <table className={c.stages} aria-label="Average time by stage">
    <thead><tr>
      <th scope="col">Stage</th>
      <th scope="col">Average time</th>
      <th scope="col">Tickets</th>
    </tr></thead>
    <tbody>
      {stages.map(([key, name, interval, team, tone]) => {
        if (!all && (key === "lead" || key === "clear")) return null;
        const {average, count} = data[key];
        return <tr key={key}>
          <th scope="row">
            <div className={c.stageName}><span className={`${s.chip} ${s[tone]}`}>{team}</span>{name}</div>
            <small>{interval}</small>
          </th>
          <td><strong>{duration(average)}</strong></td>
          <td>{count.toLocaleString("en-IN")}</td>
        </tr>;
      })}
    </tbody>
  </table>;
}

export default function CycleTimes({ data }: { data: Data }) {
  const [all, setAll] = useState(true);
  const main = (label: string, metric: Data["lead"]) => <div className={c.main}>
    <strong>{duration(metric.average)}</strong>
    <small>{metric.count ? `${metric.count.toLocaleString("en-IN")} ticket${metric.count === 1 ? "" : "s"}` : "No recorded times"}</small>
    <span>{label}</span>
  </div>;
  const line = (label: string, metric: Data["lead"]) => <div className={c.line}>
    <span>{label}</span><b>{duration(metric.average)}</b>
  </div>;
  return <section className={c.section} aria-labelledby="cycle-times">
    <header className={c.intro}>
      <h2 id="cycle-times">Checkout time by stage</h2>
      {!!data.total && <p>Averages use both recorded times and exclude cancelled tickets.</p>}
    </header>
    {!data.total ? <p className={s.muted}>No non-cancelled tickets match these filters.</p> : <>
      <div className={c.grid}>
        <article className={c.panel}>
          <h3><Icon name="list" size={18} />Booking<span className={`${s.chip} ${s.blue}`}>Ops</span></h3>
          {main("Booking to scheduled FO report", data.lead)}
          <div className={c.line}><span>Late bookings</span><b>{data.late.toLocaleString("en-IN")} of {data.total.toLocaleString("en-IN")}</b></div>
          <p className={c.note}>Booking lead time excludes the FO’s wait at the hub.</p>
        </article>
        <article className={c.panel}>
          <h3><Icon name="wrench" size={18} />Rig preparation<span className={`${s.chip} ${s.green}`}>QC / IM</span></h3>
          {main("FO arrived → rigs ready", data.wait)}
          {line("FO waiting for rigs", data.prep)}
          <div className={c.line}><span>Ready on arrival</span><b>{data.wait.count ? `${data.readyOnArrival.toLocaleString("en-IN")} of ${data.wait.count.toLocaleString("en-IN")}` : "—"}</b></div>
          <p className={c.note}>Rigs ready on arrival count as 0s for rig preparation.</p>
        </article>
        <article className={c.panel}>
          <h3><Icon name="send" size={18} />Asset handover<span className={`${s.chip} ${s.amber}`}>IM</span></h3>
          {main("FO arrival to asset issue", data.checkout)}
          {line("Wait for handover", data.pickup)}
          {line("Handover to issue", data.issue)}
          {line("Issue to FO clear out", data.clear)}
        </article>
      </div>
      <div className={c.chartBox}>
        <div className={c.head}>
          <h3>Stage comparison</h3>
          <div className={c.switcher} role="group" aria-label="Stages to compare">
            <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>Checkout only</button>
            <button type="button" aria-pressed={all} onClick={() => setAll(true)}>All stages</button>
          </div>
        </div>
        <StageTable data={data} all={all} />
        <p className={s.muted}>Each row counts only tickets with both times recorded. Stages can overlap, so the averages don’t add up to the total checkout time.</p>
      </div>
    </>}
  </section>;
}
