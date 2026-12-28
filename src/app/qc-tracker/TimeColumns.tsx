import c from "./cycle-times.module.css";

export function minuteSeconds(value: number | null) {
  if (value === null || !Number.isFinite(value) || value < 0) return "—";
  const seconds = Math.round(value * 60);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

type Point = { label: string; value: number | null; detail: string };

export default function TimeColumns({ title, points }: { title: string; points: Point[] }) {
  const max = Math.max(0, ...points.map(p => p.value ?? 0));
  return <div className={c.viewport} tabIndex={0} role="region" aria-label={title}>
    <ul className={c.columns} style={{gridTemplateColumns: `repeat(${points.length}, minmax(108px, 1fr))`}}>
      {points.map(({label, value, detail}) => (
        <li key={label} className={c.column} title={`${label}: ${value === null ? 'No recorded time' : minuteSeconds(value)} · ${detail}`}>
          <div className={c.plot}>
            <b>{minuteSeconds(value)}</b>
            <span aria-hidden="true" className={c.fill} style={{height: `${max && value !== null ? 100 * value / max : 0}%`}} />
          </div>
          <strong>{label}</strong>
          <small>{value === null ? 'No time · ' : ''}{detail}</small>
        </li>
      ))}
    </ul>
  </div>;
}
