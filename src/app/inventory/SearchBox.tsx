"use client";

import { useRef, useState } from "react";
import { inventoryQuery, type MatchMode } from "@/lib/inventory-search";
import CameraScanButton, { appendLine } from "../CameraScanButton";

/**
 * Inventory search for one or many items. Type or scan codes one per line (a scanner's Enter starts a new
 * line), or separate them with commas. Serial, IMEI, Asset Tag, rig ID, prism no., brand or model.
 * Press Filter (or Ctrl + Enter) to search all of them at once.
 */
export default function SearchBox({ defaultValue, initialMode }: { defaultValue: string; initialMode?: MatchMode }) {
  const [value, setValue] = useState(defaultValue);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [choice, setChoice] = useState(initialMode);
  const { mode, terms } = inventoryQuery(value, choice);
  const count = terms.length;
  const rows = Math.min(6, Math.max(1, value.split("\n").length));

  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 2, flex: "1 1 260px", minWidth: 220, maxWidth: 420 }}>
      <span role="group" aria-label="Search matching" style={{ display: "flex", gap: 6, marginBottom: 5 }}>
        {(["exact", "partial"] as const).map(option => (
          <button type="button" key={option} aria-pressed={option === mode}
            onClick={() => setChoice(option)} style={{ flex: 1, padding: "9px 4px", minHeight: 40,
              background: option === mode ? "var(--btn-bg)" : "var(--background)",
              color: option === mode ? "var(--btn-text)" : "var(--foreground)", fontWeight: 600 }}>
            {option === "exact" ? "Exact match" : "Partial match"}
          </button>
        ))}
      </span>
      {choice && <input type="hidden" name="match" value={choice} />}
      <textarea
        ref={ref}
        name="q"
        value={value}
        rows={rows}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          // Ctrl / Cmd + Enter searches; a plain Enter (or a scanner) starts the next line.
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            ref.current?.form?.requestSubmit();
          }
        }}
        placeholder={"Search one or many items: one per line (scan one after another) or separated by commas.\nSerial, IMEI, Asset Tag, rig ID, prism no., brand"}
        aria-label="Search inventory (one or many items)"
        style={{
          width: "100%",
          padding: "7px 10px",
          border: "1px solid var(--edge)",
          borderRadius: 6,
          font: "inherit",
          resize: "vertical",
          lineHeight: 1.35,
          boxSizing: "border-box",
        }}
      />
      <span>
        <CameraScanButton label="Scan to search" onScan={(code) => {
            setValue((v) => appendLine(v, code));
            return { ok: true, message: "Added to the search" };
          }} />
      </span>
      {count > 1 && (
        <span style={{ fontSize: "0.78rem", color: "var(--muted-text)" }}>
          {count} items to search · press Filter (or Ctrl + Enter)
        </span>
      )}
    </span>
  );
}