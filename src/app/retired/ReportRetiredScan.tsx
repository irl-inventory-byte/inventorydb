"use client";

import { useMemo, useState } from "react";
import { ITEM_TYPE_LABELS, STATUS_LABELS } from "@/lib/labels";
import { classifyScans } from "@/lib/scan";
import { STATUSES, type Status } from "@/lib/schema";
import CameraScanButton, { appendLine, type ScanOutcome } from "../CameraScanButton";
import { retireScan } from "./actions";
import ProofFiles from "../lost/ProofFiles";

/**
 * Admin/IM only: scan (or paste) item codes and retire them right from this page, instead of going
 * to the Inventory page's Correct form one item at a time. Shows each scanned code as unique and
 * ready (✓), a repeat within this batch counted once (•), or already retired (✕) before saving, so
 * you can see unique vs duplicate at a glance. Reuses the same "correct" event under the hood.
 */
export default function ReportRetiredScan({ items }: { items: { id: string; status: Status; type?: string }[] }) {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");

  const statuses = useMemo(() => new Map(items.map((i) => [i.id, i.status])), [items]);
  const typeOf = useMemo(() => new Map(items.map((i) => [i.id, i.type ?? "sd_card"])), [items]);
  // Anything not already retired can be retired.
  const allowed = useMemo(() => new Set(STATUSES.filter((s) => s !== "retired")), []);
  const results = useMemo(() => classifyScans(text, statuses, allowed), [text, statuses, allowed]);
  const unique = results.filter((r) => r.state === "ok").length;
  const duplicate = results.filter((r) => r.state === "duplicate").length;
  const alreadyRetired = results.filter((r) => r.state === "wrong").length;

  function cameraOutcome(code: string): ScanOutcome {
    const r = classifyScans(code, statuses, allowed)[0];
    if (!r || !r.id) return { ok: false, message: "Not found in the inventory" };
    const type = ITEM_TYPE_LABELS[typeOf.get(r.id) ?? "sd_card"];
    if (r.state === "wrong") return { id: r.id, type, ok: false, message: "Already retired" };
    return { id: r.id, type, ok: true, message: "Will be retired" };
  }

  return (
    <details style={{ margin: "4px 0 16px" }}>
      <summary style={{ cursor: "pointer", color: "var(--link-text)", fontWeight: 600 }}>Scan to retire ▾</summary>
      <form
        action={retireScan}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          marginTop: 8,
          padding: 12,
          border: "1px solid var(--edge)",
          borderRadius: 10,
          background: "var(--soft-bg)",
          maxWidth: 560,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ fontSize: "0.82rem", color: "var(--muted-text)" }}>Scan or paste item codes, one per line</span>
          <CameraScanButton onScan={(code) => { setText((t) => appendLine(t, code)); return cameraOutcome(code); }} />
        </div>
        <textarea
          name="scanned"
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Scan items here. Each code on its own line."
          spellCheck={false}
          autoComplete="off"
          style={{ width: "100%", fontFamily: "monospace", fontSize: "0.85rem", padding: 8, borderRadius: 6, border: "1px solid var(--edge)" }}
        />
        {results.length > 0 && (
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2, fontSize: "0.82rem" }}>
            {results.map((r, i) => (
              <li key={`${r.code}-${i}`} style={{ color: r.state === "ok" ? "var(--ok-text)" : r.state === "duplicate" ? "var(--muted-text)" : "var(--error-text)" }}>
                {r.state === "ok" ? "✓" : r.state === "duplicate" ? "•" : "✕"} <code>{r.id ?? r.code}</code>
                {r.state === "wrong" && ` — already ${STATUS_LABELS[r.status as Status] ?? r.status}`}
                {r.state === "unknown" && " — not found"}
                {r.state === "duplicate" && " — scanned twice, counted once"}
              </li>
            ))}
          </ul>
        )}
        {results.length > 0 && (
          <span style={{ fontSize: "0.8rem", color: "var(--muted-text)" }}>
            {unique} unique · {duplicate} duplicate · {alreadyRetired} already retired
          </span>
        )}
        <input
          name="note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Reason (required) — why retired"
          required
          style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.85rem" }}
        />
        <ProofFiles />
        <button
          type="submit"
          disabled={unique === 0}
          style={{
            alignSelf: "flex-start",
            fontSize: "0.85rem",
            padding: "6px 14px",
            borderRadius: 6,
            border: "1px solid var(--edge)",
            background: unique === 0 ? "var(--soft-bg)" : "var(--btn-bg)",
            borderColor: unique === 0 ? "#94a3b8" : "var(--edge)",
            color: "var(--btn-text)",
            cursor: unique === 0 ? "not-allowed" : "pointer",
          }}
        >
          Retire {unique > 0 ? unique : ""}
        </button>
      </form>
    </details>
  );
}