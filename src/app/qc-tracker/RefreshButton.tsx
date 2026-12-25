"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";
import s from "./tracker.module.css";

const AUTO_MS = 20_000;

/**
 * Reloads the bookings so the latest QC / IM status shows without leaving the page. Also reloads by itself
 * every 20 s, so a step someone else just pressed greys out here too. It skips a reload while the tab is
 * hidden. QC keeps refreshing while typing: keyed booking forms keep unsaved rig IDs.
 */
export default function RefreshButton({ liveQc = false, manualOnly = false }: { liveQc?: boolean; manualOnly?: boolean }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  useEffect(() => {
    if (manualOnly) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const el = document.activeElement;
      if (!liveQc && el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return;
      if (!liveQc && document.querySelector("main details[open]")) return;
      start(() => router.refresh());
    }, AUTO_MS);
    return () => window.clearInterval(id);
  }, [router, liveQc, manualOnly]);
  return (
    <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} disabled={busy} onClick={() => start(() => router.refresh())}>
      {busy ? "Refreshing…" : "↻ Refresh"}
    </button>
  );
}
