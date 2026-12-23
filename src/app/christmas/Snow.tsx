import css from "./christmas.module.css";

/** About 50 slow snowflakes. Fixed positions so the server and the browser draw the same thing. */
const FLAKES = Array.from({ length: 50 }, (_, i) => {
  const r = (n: number) => ((Math.sin(i * 12.9898 + n * 78.233) * 43758.5453) % 1 + 1) % 1;
  return { left: r(1) * 100, size: 2 + r(2) * 5, duration: 9 + r(3) * 10, delay: -r(4) * 19 };
});

export default function Snow() {
  return (
    <div className={css.snow} aria-hidden>
      {FLAKES.map((f, i) => (
        <span
          key={i}
          className={css.flake}
          style={{ left: `${f.left}%`, width: f.size, height: f.size, animationDuration: `${f.duration}s`, animationDelay: `${f.delay}s` }}
        />
      ))}
    </div>
  );
}
