"use client";

import { useEffect, useRef, useState } from "react";

const STORAGE_KEY = "ui-sound-enabled";

/**
 * Christmas click (user 2026-12-23, option B of the sample): each click plays the next few notes of
 * "We Wish You a Merry Christmas" instead of the plain click, so clicking around plays the song.
 * Stays on until the user asks for the normal click back: then set this to false.
 */
const CHRISTMAS = false;
const SONG_POS_KEY = "ui-christmas-song-pos";
const NOTE: Record<string, number> = { G4: 392, A4: 440, B4: 493.88, C5: 523.25, D5: 587.33, E5: 659.25, F5: 698.46 };
/** One entry per click: [note, beats]. */
const SONG: [string, number][][] = [
  [["G4", 1], ["C5", 1], ["C5", 0.5], ["D5", 0.5]], // We wish you a
  [["C5", 0.5], ["B4", 0.5], ["A4", 1], ["A4", 1]], // Merry Christmas
  [["A4", 1], ["D5", 1], ["D5", 0.5], ["E5", 0.5]], // we wish you a
  [["D5", 0.5], ["C5", 0.5], ["B4", 1], ["G4", 1]], // Merry Christmas
  [["G4", 1], ["E5", 1], ["E5", 0.5], ["F5", 0.5]], // we wish you a
  [["E5", 0.5], ["D5", 0.5], ["C5", 1], ["A4", 1]], // Merry Christmas
  [["G4", 0.5], ["G4", 0.5], ["A4", 1], ["D5", 1]], // and a happy
  [["B4", 1], ["C5", 2]], // New Year!
];
const BEAT = 0.22;

/** A soft bell tone (sine plus a quiet overtone) starting at `start`. */
function bell(ctx: AudioContext, freq: number, start: number, len: number) {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.16, start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + len);
  gain.connect(ctx.destination);
  const over = ctx.createGain();
  over.gain.value = 0.25;
  over.connect(gain);
  for (const [f, to] of [[freq, gain], [freq * 2.01, over]] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = f;
    osc.connect(to);
    osc.start(start);
    osc.stop(start + len + 0.05);
  }
}

/**
 * Drop this ONCE in the root layout (src/app/layout.tsx, inside <body>, alongside your other
 * top-level content) and it does two things for the whole app:
 *
 * 1. Plays a short click sound whenever the user clicks any button, link, or submit input,
 *    anywhere in the app — no changes needed to individual buttons/links.
 * 2. Renders a small floating speaker icon (bottom-right) that toggles the sound on/off. The
 *    choice is remembered (localStorage) across visits and tabs.
 *
 * No audio file needed — the "click" is synthesized with the Web Audio API, so there's nothing
 * to upload or host.
 */
export default function SoundToggle() {
  const [enabled, setEnabled] = useState(true);
  const [ready, setReady] = useState(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  // When the last song notes end, so quick clicks queue up instead of playing over each other.
  const busyUntilRef = useRef(0);

  // Load the saved preference once, on mount.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved !== null) setEnabled(saved === "1");
    } catch {
      // localStorage unavailable (private mode, etc.) — just use the default.
    }
    setReady(true);
  }, []);

  // Keep every tab/page in sync if the user flips the toggle elsewhere.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && e.newValue !== null) setEnabled(e.newValue === "1");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The actual click-sound listener. Delegated on document so it covers every button/link that
  // exists now or gets added later, on every page, without touching those components.
  useEffect(() => {
    const playClick = () => {
      if (!enabled) return;
      try {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtxRef.current) audioCtxRef.current = new Ctx();
        const ctx = audioCtxRef.current;
        if (ctx.state === "suspended") ctx.resume();

        if (CHRISTMAS) {
          let pos = 0;
          try {
            pos = Number(localStorage.getItem(SONG_POS_KEY)) || 0;
          } catch {}
          const part = SONG[pos % SONG.length];
          // Don't let a burst of clicks build a long queue: start at most 1 s ahead.
          let t = Math.min(Math.max(ctx.currentTime + 0.01, busyUntilRef.current), ctx.currentTime + 1);
          for (const [n, beats] of part) {
            bell(ctx, NOTE[n], t, Math.max(0.25, beats * BEAT * 1.4));
            t += beats * BEAT;
          }
          busyUntilRef.current = t;
          try {
            localStorage.setItem(SONG_POS_KEY, String((pos + 1) % SONG.length));
          } catch {}
          return;
        }

        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.003);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.07);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.08);
      } catch {
        // Ignore — a missing/blocked AudioContext should never break a click.
      }
    };

    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      const clickable = target.closest('button, a, input[type="submit"], input[type="button"], [role="button"]');
      if (clickable) playClick();
    };

    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [enabled]);

  const toggle = () => {
    const next = !enabled;
    setEnabled(next);
    try {
      localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Best-effort only — the toggle still works for the rest of this page load either way.
    }
  };

  if (!ready) return null;

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={enabled ? "Mute click sounds" : "Enable click sounds"}
      title={enabled ? "Click sounds: on" : "Click sounds: off"}
      style={{
        // Next to the light/dark button (ThemeToggle sits at bottom:16/right:16).
        position: "fixed",
        bottom: 16,
        right: 64,
        zIndex: 9999,
        width: 40,
        height: 40,
        borderRadius: "50%",
        border: "1px solid var(--muted-text)",
        background: "var(--background)",
        color: "var(--foreground)",
        boxShadow: "0 2px 10px rgba(0,0,0,0.18)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "1.1rem",
        lineHeight: 1,
        cursor: "pointer",
      }}
    >
      {enabled ? "🔊" : "🔇"}
    </button>
  );
}