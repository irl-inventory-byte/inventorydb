"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Stock warning on the booking form: how many QC-passed rigs are free (not set aside and not already
 * promised to other open bookings). Turns red when the form's "Number of rigs" is more than that.
 */
export default function RigStockHint({ free, already = 0 }: { free: number; already?: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const [want, setWant] = useState(0);
  useEffect(() => {
    const rigs = box.current?.closest("form")?.querySelector<HTMLInputElement>('input[name="rigs"]');
    if (!rigs) return;
    const read = () => setWant(Number(rigs.value) || 0);
    read();
    rigs.addEventListener("input", read);
    return () => rigs.removeEventListener("input", read);
  }, []);
  // An edit's own rigs are already counted as promised, so add them back.
  const left = free + already;
  const short = want > left;
  return (
    <span ref={box} style={{ fontSize: "0.8rem", fontWeight: 600, color: short ? "var(--error-text)" : "var(--muted-text)" }}>
      {short
        ? `Stock warning: only ${Math.max(0, left)} QC-passed / RTD rig${left === 1 ? "" : "s"} free right now. QC may be short; you can still book.`
        : `${Math.max(0, left)} QC-passed / RTD rig${left === 1 ? "" : "s"} free right now.`}
    </span>
  );
}
