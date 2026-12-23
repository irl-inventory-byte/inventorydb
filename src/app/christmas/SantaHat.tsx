import css from "./christmas.module.css";

/** A small Santa hat sitting on the top-left corner of the Instawork logo chip. */
export default function SantaHat() {
  return (
    <svg className={css.hat} viewBox="0 0 64 56" aria-hidden>
      <path d="M6 44 C 14 18, 34 2, 52 8 C 46 16, 46 30, 50 44 Z" fill="#d62828" />
      <path d="M30 10 C 38 6, 46 6, 52 8 C 47 13, 46 20, 46 26 C 40 18, 36 13, 30 10 Z" fill="#a4161a" />
      <circle cx="54" cy="8" r="7" fill="#fefefe" />
      <rect x="2" y="40" width="54" height="13" rx="6.5" fill="#fefefe" />
    </svg>
  );
}
