"use client";

import TimeColumns, { minuteSeconds } from "./TimeColumns";
import { useState } from "react";
import type { cycleTimes } from "./cycle-times";
import s from "./tracker.module.css";
import c from "./cycle-times.module.css";

type Data = ReturnType<typeof cycleTimes>;
export default function CycleTimes({ data }: { data: Data }) {
  const [all, setAll] = useState(false);
  const stage = (label: string, metric: Data["lead"]) => ({
    label, value: metric.average, detail: `${metric.count} ticket${metric.count === 1 ? "" : "s"}`,
  });
  const main = (label: string, metric: Data["lead"]) => <div className={c.main}>
    <span>{label}</span><strong>{minuteSeconds(metric.average)}</strong>
    <small>{metric.count ? `${metric.count} ticket${metric.count === 1 ? "" : "s"}` : "No recorded times"}</small>
  </div>;
  const line = (label: string, metric: Data["lead"]) => <div className={c.line}>
    <span>{label}</span><b>{minuteSeconds(metric.average)}</b>
  </div>;
  return <section className={c.section} aria-labelledby="cycle-times">
    <h2 id="cycle-times">Checkout time by stage</h2>
    {!data.total ? <p className={s.muted}>No non-cancelled tickets match these filters.</p> : <>
      <p className={s.muted}>Average time across tickets with both timestamps. Cancelled tickets are excluded.</p>
      <div className={c.grid}>
        <article className={c.panel}>
          <h3><span className={`${s.chip} ${s.blue}`}>Ops</span> Booking</h3>
          {main("Booking to scheduled FO report", data.lead)}
          <div className={c.line}><span>Late bookings</span><b>{data.late} of {data.total}</b></div>
          <small>Planning time is separate from the FO’s wait at the hub.</small>
        </article>
        <article className={c.panel}>
          <h3><span className={`${s.chip} ${s.green}`}>QC / IM</span> Rig preparation</h3>
          {main("FO wait for rigs after arrival", data.wait)}
          {line("Prep start to ready", data.prep)}
          <div className={c.line}><span>Ready on arrival</span><b>{data.wait.count ? `${data.readyOnArrival} of ${data.wait.count}` : "—"}</b></div>
          <small>Rig bookings only. Rigs ready before arrival count as zero wait.</small>
        </article>
        <article className={c.panel}>
          <h3><span className={`${s.chip} ${s.amber}`}>IM</span> Asset handover</h3>
          {main("FO report to assets issued", data.checkout)}
          {line("Report to handover start", data.pickup)}
          {line("Handover start to issue", data.issue)}
          {line("Issue to FO clear out", data.clear)}
        </article>
      </div>
      <div className={c.chartBox}>
        <div className={c.head}>
          <h3>Stage comparison · Average</h3>
          <div className={c.switcher} role="group" aria-label="Stages to compare">
            <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>Checkout only</button>
            <button type="button" aria-pressed={all} onClick={() => setAll(true)}>All stages</button>
          </div>
        </div>
        <TimeColumns title="Time by checkout stage" points={[
          ...(all ? [stage("Booking lead", data.lead)] : []),
          stage("Rig prep", data.prep), stage("FO rig wait", data.wait),
          stage("IM pickup", data.pickup), stage("Asset issue", data.issue),
          ...(all ? [stage("FO clear out", data.clear)] : []),
        ]} />
        <p className={s.muted}>Stages can overlap. Compare the times rather than adding them together.</p>
      </div>
    </>}
  </section>;
}
