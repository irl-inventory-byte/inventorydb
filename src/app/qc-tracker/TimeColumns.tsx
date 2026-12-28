import c from "./cycle-times.module.css";

export function duration(v: number | null) {
  if (v === null) return "—";
  if (v > 0 && v < 1) return "<1 min";
  const minutes = Math.round(v);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

export function minuteSeconds(value: number | null) {
  if (value === null) return "—";
  const seconds = Math.round(value * 60);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

type Point = { label: string; value: number | null; detail: string };

export default function TimeColumns({ title, points, showSeconds = false }: { title: string; points: Point[]; showSeconds?: boolean }) {
  const max = Math.max(0, ...points.map(p => p.value ?? 0));
  return <div className={c.viewport} tabIndex={0} role="region" aria-label={title}>
    <ul className={c.columns} style={{gridTemplateColumns: `repeat(${points.length}, minmax(${showSeconds ? 108 : 92}px, 1fr))`}}>
      {points.map(({label, value, detail}) => (
        <li key={label} className={c.column} title={`${label}: ${value === null ? 'No recorded time' : showSeconds ? minuteSeconds(value) : `${Number(value.toFixed(2))} minutes`} · ${detail}`}>
          <div className={c.plot}>
            <b>{showSeconds ? minuteSeconds(value) : duration(value)}</b>
            <span aria-hidden="true" className={c.fill} style={{height: `${max && value !== null ? 100 * value / max : 0}%`}} />
          </div>
          <strong>{label}</strong>
          <small>{value === null ? 'No time · ' : ''}{detail}</small>
        </li>
      ))}
    </ul>
  </div>;
}
