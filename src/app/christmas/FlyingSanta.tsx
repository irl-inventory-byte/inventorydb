import css from "./christmas.module.css";

/** Two reindeer heads/bodies, drawn at (0,0). */
function Reindeer({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x},${y})`}>
      <ellipse cx={0} cy={0} rx={22} ry={9} fill="#8a5a3c" />
      <rect x={-16} y={5} width={4} height={16} rx={2} fill="#6b4530" transform="rotate(25 -14 5)" />
      <rect x={-6} y={5} width={4} height={16} rx={2} fill="#6b4530" transform="rotate(-20 -4 5)" />
      <rect x={8} y={5} width={4} height={16} rx={2} fill="#6b4530" transform="rotate(30 10 5)" />
      <rect x={15} y={5} width={4} height={16} rx={2} fill="#6b4530" transform="rotate(-25 17 5)" />
      <path d="M16,-4 Q24,-18 30,-20" stroke="#8a5a3c" strokeWidth={7} fill="none" strokeLinecap="round" />
      <ellipse cx={33} cy={-21} rx={8} ry={6} fill="#8a5a3c" />
      <path d="M30,-26 l-3,-10 m3,10 l4,-11 m-4,4 l-6,-3 m8,0 l5,-4" stroke="#d9b38c" strokeWidth={2} fill="none" strokeLinecap="round" />
      <circle cx={35} cy={-23} r={1.3} fill="#1b1b1b" />
    </g>
  );
}

/** Cartoon Santa on his sleigh, flying across the top of the home page every 30 s (user approved 2026-12-23). */
export default function FlyingSanta() {
  return (
    <div className={css.sleigh} aria-hidden>
      <svg viewBox="0 0 300 90">
        <path d="M118,52 Q170,40 205,38 Q235,36 262,30" stroke="#d9b38c" strokeWidth={1.5} fill="none" />
        <Reindeer x={200} y={44} />
        <Reindeer x={250} y={34} />
        <circle cx={291} cy={14} r={3.5} fill="#e53935" />
        <path d="M10,48 L110,48 Q118,48 118,58 L118,64 Q118,72 108,72 L30,72 Q14,72 10,60 Z" fill="#c62828" />
        <path d="M10,48 L110,48" stroke="#e9a27c" strokeWidth={3} />
        <path d="M6,80 L112,80 Q126,80 128,68" stroke="#e9a27c" strokeWidth={3.5} fill="none" strokeLinecap="round" />
        <line x1={34} y1={72} x2={34} y2={80} stroke="#e9a27c" strokeWidth={3} />
        <line x1={96} y1={72} x2={96} y2={80} stroke="#e9a27c" strokeWidth={3} />
        <ellipse cx={28} cy={40} rx={18} ry={16} fill="#a85538" />
        <rect x={18} y={22} width={12} height={10} fill="#3f7a5c" />
        <rect x={30} y={24} width={10} height={9} fill="#f2b56b" />
        <ellipse cx={74} cy={40} rx={20} ry={16} fill="#d32f2f" />
        <rect x={56} y={44} width={36} height={5} fill="#fff" />
        <circle cx={74} cy={20} r={11} fill="#f2c4a0" />
        <path d="M62,22 Q74,42 86,22 Q80,30 74,30 Q68,30 62,22Z" fill="#fff" />
        <path d="M62,16 Q70,0 88,6 Q84,10 85,15 Z" fill="#d32f2f" />
        <rect x={61} y={13} width={26} height={5} rx={2.5} fill="#fff" />
        <circle cx={89} cy={6} r={3.5} fill="#fff" />
        <circle cx={70} cy={21} r={1.3} fill="#1b1b1b" />
        <circle cx={78} cy={21} r={1.3} fill="#1b1b1b" />
        <path d="M90,36 Q102,30 112,38" stroke="#d32f2f" strokeWidth={6} fill="none" strokeLinecap="round" />
        <circle cx={114} cy={39} r={4} fill="#1b1b1b" />
      </svg>
    </div>
  );
}
