"use client";

import { createContext, useEffect, useState, type ReactNode } from "react";
import { ticketTime } from "../handover/send/ticket-time";

export const BookingNow = createContext<number | null>(null);

// Share one server sample and one minute timer across all edit and bulk rows.
export function BookingClock({ initialNow, children }: { initialNow: number; children: ReactNode }) {
  const [now, setNow] = useState(initialNow);
  useEffect(() => {
    let offset = initialNow - performance.now();
    let timer: number;
    let sample = 0;
    function tick() {
      window.clearTimeout(timer);
      const current = offset + performance.now();
      setNow(current);
      // HH:mm inputs can only cross the cutoff on a minute boundary.
      timer = window.setTimeout(tick, Math.ceil(60_000 - current % 60_000));
    }
    async function sync() {
      if (document.hidden) return;
      tick();
      const request = ++sample;
      try {
        const server = await ticketTime();
        if (request !== sample || !Number.isFinite(server)) return;
        offset = Math.max(offset, server - performance.now());
        tick();
      } catch {
        // Keep advancing the last sample offline. Save still validates on the server.
      }
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) void sync();
    }
    void sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", sync);
    window.addEventListener("online", sync);
    return () => {
      ++sample;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", sync);
      window.removeEventListener("online", sync);
    };
  }, [initialNow]);

  return <BookingNow.Provider value={now}>{children}</BookingNow.Provider>;
}
