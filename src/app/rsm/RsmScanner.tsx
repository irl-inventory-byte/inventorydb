"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import CameraScanButton, { type ScanOutcome } from "../CameraScanButton";
import cam from "../camerascan.module.css";
import { rsmScan } from "./actions";

/** The RSM's two buttons: scan to take a demo rig, scan to return it. Each scan is saved at once. */
export default function RsmScanner() {
  const router = useRouter();
  const [rows, setRows] = useState<{ key: number; mode: "take" | "return"; code: string; outcome: ScanOutcome }[]>([]);

  const button = (mode: "take" | "return", label: string) => (
    <CameraScanButton
      label={label}
      onScan={(code) => rsmScan(mode, code)}
      onResult={(code, outcome) => setRows((list) => [{ key: Date.now() + list.length, mode, code, outcome }, ...list])}
      onClose={(ok) => ok > 0 && router.refresh()}
    />
  );

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section>
        <h2 style={{ fontSize: "1.05rem", margin: "0 0 6px" }}>Take a demo rig</h2>
        {button("take", "Scan to take")}
      </section>
      <section>
        <h2 style={{ fontSize: "1.05rem", margin: "0 0 6px" }}>Return a demo rig</h2>
        {button("return", "Scan to return")}
      </section>
      {rows.length > 0 && (
        <div className={cam.added} aria-live="polite">
          <div className={cam.addedHead}>
            <strong>Just scanned</strong>
            <button type="button" className={cam.addedClear} onClick={() => setRows([])}>
              Clear
            </button>
          </div>
          <ul className={cam.addedList}>
            {rows.map((r) => (
              <li key={r.key} className={r.outcome.ok ? cam.addedOk : cam.addedBad}>
                <span aria-hidden>{r.outcome.ok ? "✓" : "✕"}</span>
                <code>{r.outcome.id ?? r.code}</code>
                <span className={cam.addedType}>{r.mode === "take" ? "Take" : "Return"}</span>
                <span>{r.outcome.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
