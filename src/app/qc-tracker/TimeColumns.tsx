import HourlyWaitPlot, { type HourlyPoint } from "./HourlyWaitPlot";
import c from "./hourly-wait.module.css";

import { durationMinutes as minuteSeconds } from "@/lib/duration";
export { minuteSeconds };

export default function HourlyWaitLine({ title, points }: { title: string; points: HourlyPoint[] }) {
  const timed = points.some(p => p.value !== null);
  return <>
    {timed ? <HourlyWaitPlot title={title} points={points} /> :
      <p>No completed waits for these arrivals yet.</p>}
    <details className={c.details} open={!timed}>
      <summary>Hourly details</summary>
      <table aria-label={title}>
        <thead>
          <tr><th scope="col">Hour (IST)</th><th scope="col">Average wait</th><th scope="col">Tickets</th></tr>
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
    </details>
  </>;
}
