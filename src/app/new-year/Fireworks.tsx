/** Shared SVG definitions for the clock stars and midnight fireworks. */
export default function Fireworks() {
  return (
    <svg aria-hidden="true" width="0" height="0" style={{ position: "absolute" }}>
      <defs>
        <path id="ny-star" d="M0 -5Q.6 -.5 4 0Q.6 .5 0 5Q-.6 .5 -4 0Q-.6 -.5 0 -5" />
        <g id="ny-rays" fill="currentColor">
          <path d="M0 -5 Q-1.6 -34 0 -73 Q1.2 -42 0 -5 M0 -20 Q3 -49 9 -63 Q4 -44 0 -20" />
          <path d="M0 -78v-10 M10 -65l2 -5 M5 -28L14 -53" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeDasharray=".3 3.5" />
          <circle cy="-92" r="1.4" />
          <use href="#ny-star" x="13" y="-77" />
        </g>
        <radialGradient id="ny-flare">
          <stop stopColor="#ffe6ae" />
          <stop offset=".16" stopColor="#ffe6ae" stopOpacity=".65" />
          <stop offset="1" stopColor="#ffe6ae" stopOpacity="0" />
        </radialGradient>
        <g id="ny-burst">
          {Array.from({ length: 24 }, (_, i) => (
            <use key={i} href="#ny-rays" transform={`rotate(${i * 15}) scale(${[1, .68, .93, .51, .85, .77, .64][i % 7]})`} />
          ))}
          <circle r="32" fill="url(#ny-flare)" />
          <use href="#ny-star" fill="#edfffd" transform="scale(2.5)" />
        </g>
      </defs>
    </svg>
  );
}
