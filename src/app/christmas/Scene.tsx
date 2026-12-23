import css from "./christmas.module.css";

/** One hanging copper bauble: string, ball and a small shine. */
function Bauble({ x, len, r, fill, shine }: { x: number; len: number; r: number; fill: string; shine: string }) {
  return (
    <>
      <line x1={x} y1={0} x2={x} y2={len} stroke="#d9b38c" strokeWidth={1.2} />
      <circle cx={x} cy={len + r} r={r} fill={fill} />
      <circle cx={x - r / 3} cy={len + r - r / 3} r={r / 3.5} fill={shine} opacity={0.7} />
    </>
  );
}

/** Copper ornaments in the top corners and a snowy town along the bottom (user's reference picture, 2026-12-23). */
export default function Scene() {
  return (
    <div className={css.scene} aria-hidden>
      <svg className={css.ornLeft} viewBox="0 0 150 170">
        <Bauble x={30} len={70} r={15} fill="#c8734f" shine="#f0b896" />
        <Bauble x={75} len={35} r={11} fill="#a85538" shine="#e9a27c" />
        <Bauble x={112} len={100} r={12} fill="#d98a62" shine="#fbd3bb" />
      </svg>
      <svg className={css.ornRight} viewBox="0 0 150 170">
        <Bauble x={40} len={90} r={13} fill="#d98a62" shine="#fbd3bb" />
        <Bauble x={85} len={40} r={11} fill="#a85538" shine="#e9a27c" />
        <Bauble x={122} len={65} r={15} fill="#c8734f" shine="#f0b896" />
      </svg>
      <svg className={css.town} viewBox="0 0 1400 190" preserveAspectRatio="xMidYMax slice">
        <defs>
          <g id="xmasTree">
            <polygon points="0,-90 22,-40 12,-40 30,0 -30,0 -12,-40 -22,-40" fill="#3f7a5c" />
            <polygon points="0,-90 22,-40 12,-40 30,0 0,0" fill="#356b50" />
            <rect x={-4} y={0} width={8} height={10} fill="#6b4a36" />
            <circle cx={-8} cy={-30} r={3} fill="#e9a27c" />
            <circle cx={10} cy={-55} r={2.5} fill="#e9a27c" />
            <circle cx={6} cy={-15} r={3} fill="#fbd3bb" />
          </g>
          <g id="xmasHouse">
            <rect x={-55} y={-60} width={110} height={60} fill="#efe6dc" />
            <polygon points="-68,-58 0,-110 68,-58" fill="#c8734f" />
            <path d="M-72,-56 Q-40,-72 0,-112 Q40,-72 72,-56 Q40,-64 0,-98 Q-40,-64 -72,-56Z" fill="#fff" />
            <rect x={-35} y={-45} width={20} height={20} rx={2} fill="#f2b56b" />
            <rect x={15} y={-45} width={20} height={20} rx={2} fill="#f2b56b" />
            <rect x={-10} y={-32} width={20} height={32} rx={3} fill="#a85538" />
            <rect x={30} y={-108} width={14} height={30} fill="#a85538" />
            <rect x={27} y={-112} width={20} height={7} rx={3} fill="#fff" />
          </g>
          <g id="xmasTower">
            <rect x={-38} y={-120} width={76} height={120} fill="#efe6dc" />
            <polygon points="-46,-118 0,-205 46,-118" fill="#c8734f" />
            <path d="M-50,-116 Q-25,-132 0,-140 Q25,-132 50,-116 Q25,-124 0,-128 Q-25,-124 -50,-116Z" fill="#fff" />
            <circle cx={0} cy={-210} r={6} fill="#e9a27c" />
            <rect x={-14} y={-95} width={28} height={34} rx={14} fill="#f2b56b" />
            <rect x={-14} y={-40} width={28} height={40} rx={3} fill="#a85538" />
          </g>
        </defs>
        <path d="M0,170 Q200,150 400,165 T800,160 T1200,162 T1400,158 L1400,190 L0,190Z" fill="#f4efe9" />
        <use href="#xmasTree" transform="translate(40,170) scale(1.1)" />
        <use href="#xmasTree" transform="translate(95,172) scale(.8)" />
        <use href="#xmasHouse" transform="translate(210,172) scale(.9)" />
        <use href="#xmasTree" transform="translate(330,168) scale(1.2)" />
        <use href="#xmasTree" transform="translate(385,170) scale(.75)" />
        <use href="#xmasTree" transform="translate(560,168) scale(.9)" />
        <use href="#xmasTree" transform="translate(840,168) scale(.85)" />
        <use href="#xmasTree" transform="translate(900,170) scale(1.15)" />
        <use href="#xmasHouse" transform="translate(1040,170) scale(1)" />
        <use href="#xmasTower" transform="translate(1200,170) scale(.85)" />
        <use href="#xmasTree" transform="translate(1310,168) scale(1)" />
        <use href="#xmasTree" transform="translate(1365,170) scale(.8)" />
        <path d="M0,176 Q300,164 700,174 T1400,170 L1400,190 L0,190Z" fill="#ffffff" />
      </svg>
    </div>
  );
}
