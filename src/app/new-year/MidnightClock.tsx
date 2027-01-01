import { memo } from "react";
import css from "./new-year.module.css";

const marks = ["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
const rings = [[150, 1], [154, .5], [196, .35], [252, .5], [256, .25], [420, .3],
  [560, .5], [566, .3], [640, .4], [720, .5], [726, .3], [860, .4]];
const stars = [[-200,-84],[220,-76],[-610,-68],[622,-86],[-655,170],[600,240],[-590,390],[660,480],[-640,600],[605,690]];

const Field = memo(function Field() {
  return (
    <svg className={css.fieldArt} width="2" height="2" viewBox="-1 -1 2 2" aria-hidden="true">
      <g fill="none" stroke="#d8b978" strokeWidth=".7">
        <g className={css.rays}>
          {Array.from({length: 36}, (_, i) => (
            <path key={i} transform={`rotate(${i*10})`} d="M0 -170V-1500 M7 -158L9 -205 M15 -169L37 -418 M21 -157L31 -238" />
          ))}
        </g>
        {rings.map(([r,opacity]) => <circle key={r} r={r} opacity={opacity} />)}
        {[175, 280, 493, 690].map(r => <circle key={r} r={r} strokeDasharray=".2 34" strokeWidth="2" strokeLinecap="round" opacity=".65" />)}
      </g>
      <g fill="#d8b978">
        {stars.map(([x,y],i) => <use key={x} href="#ny-star" className={css.star} style={{animationDelay:`-${i * .7}s`}} transform={`translate(${x} ${y}) scale(2.6)`} />)}
      </g>
    </svg>
  );
});

const Face = memo(function Face() {
  return <>
    <defs>
      <radialGradient id="gala-face">
        <stop stopColor="#fff3d3"/><stop offset=".62" stopColor="#f0dba9"/><stop offset="1" stopColor="#cba765"/>
      </radialGradient>
      <radialGradient id="gala-halo">
        <stop offset=".6" stopColor="#ffe3a0" stopOpacity=".75"/><stop offset="1" stopColor="#e2b85f" stopOpacity="0"/>
      </radialGradient>
    </defs>
    <circle className={css.glow} r="196" fill="url(#gala-halo)" />
    <circle r="146" fill="#0c0b09" stroke="#f3deb0" strokeWidth="1.4"/>
    <circle r="143" fill="url(#gala-face)"/>
    <g fill="none" stroke="#7b5c24" strokeWidth=".45" opacity=".6">
      {Array.from({length:24},(_,i) => <ellipse key={i} rx="58" ry="21" transform={`rotate(${i * 7.5})`}/>)}
      <circle r="80"/><circle r="83"/>
    </g>
    <g fill="none" stroke="#17130b" strokeWidth=".6"><circle r="128"/><circle r="93"/></g>
    <g fill="#17130b" fontFamily="NYGala,serif" fontSize="21" textAnchor="middle">
      {marks.map((mark,i) => <g key={mark} transform={`rotate(${30*i})`}>
        <path d="M-2.7 -141L0 -130L2.7 -141ZM14.7 -140L14 -134M29 -138L28 -132M43.5 -134L41.7 -128M57 -129L55 -123" stroke="#17130b" strokeWidth=".8"/>
        <text y="-108">{mark}</text>
      </g>)}
    </g>
  </>;
});

export default function MidnightClock({seconds}: {seconds: number}) {
  // Midnight IST is 12 o'clock. Unwrapped angles avoid a backwards jump at each minute.
  return <>
    <Field />
    <svg className={css.dial} width="2" height="2" viewBox="-1 -1 2 2" aria-hidden="true">
      <Face />
      <g className={css.hand} style={{rotate:`${-seconds / 120}deg`}}>
        <path fill="#17130b" d="M-2.5 12L-2 -38C-11 -46 -7 -58 0 -80C7 -58 11 -46 2 -38L2.5 12z"/>
        <path fill="#eed9a8" d="M0 -67C-4 -55 -5 -48 0 -43C5 -48 4 -55 0 -67z"/>
      </g>
      <path className={css.hand} style={{rotate:`${-seconds / 10}deg`}} fill="#17130b" d="M-2 14L-2.6 -30L0 -127L2.6 -30L2 14z"/>
      <g className={css.hand} style={{rotate:`${-seconds * 6}deg`}} stroke="#a11c22" strokeWidth="1.5">
        <path d="M0 10V-136"/><circle cy="-112" r="4" fill="none"/>
      </g>
      <circle r="6" fill="#17130b"/><circle r="2.5" fill="#e8cd91"/>
    </svg>
  </>;
}
