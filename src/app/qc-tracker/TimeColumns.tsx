import HourlyWaitPlot, { HourAxis, type HourlyPoint } from "./HourlyWaitPlot";
import c from "./hourly-wait.module.css";

import { durationMinutes as minuteSeconds } from "@/lib/duration";
export { minuteSeconds };

export default function HourlyWaitLine({ title, points }: { title: string; points: HourlyPoint[] }) {
  const timed = points.some(p => p.value !== null);
  const heading = <div className={c.heading}>
    <h3>Peak hours · Average FO wait</h3>
    <p>FO arrival to asset issue, by arrival hour · 00:00–23:00 IST</p>
  </div>;
  return <>
    {timed ? <HourlyWaitPlot title={title} points={points}>{heading}</HourlyWaitPlot> :
      <figure className={c.figure} aria-label={title}>
        <figcaption>{heading}</figcaption>
        <div className={c.empty}>
          <p>{points.length ? "No completed waits for these arrivals yet." : "No arrivals for these filters."}</p>
          <HourAxis />
        </div>
      </figure>}
    {points.length > 0 && <details className={c.details} open={!timed}>
      <summary>Hourly details</summary>
      <table aria-label={title}>
        <thead>
          <tr><th scope="col">Hour (IST)</th><th scope="col">Average wait</th><th scope="col">Timed / arrivals</th></tr>
        </thead>
        <tbody>
          {points.map(({label, value, detail}) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td><b>{minuteSeconds(value)}</b></td>
              <td>{detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>}
  </>;
}
