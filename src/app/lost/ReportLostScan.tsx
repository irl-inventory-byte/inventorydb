"use client";

import { useMemo, useState } from "react";
import { ITEM_TYPE_LABELS, ROLE_LABELS, STATUS_LABELS } from "@/lib/labels";
import { classifyScans } from "@/lib/scan";
import { ROLES, STATUSES, type Status } from "@/lib/schema";
import CameraScanButton, { appendLine, type ScanOutcome } from "../CameraScanButton";
import MultiSelect from "../inventory/MultiSelect";
import { reportLostScan } from "./actions";
import ProofFiles from "./ProofFiles";

/**
 * Admin/IM only: scan (or paste) item codes and report them as Lost or Broken right from this page,
 * instead of going to the Inventory page's Correct form. Reuses the same "correct" event under the
 * hood (see lib/lost.ts), so the report shows up exactly like one made there.
 */
export default function ReportLostScan({
  status,
  items,
  hubs,
  people,
}: {
  status: Status;
  items: { id: string; status: Status; type?: string }[];
  hubs: { id: string; name: string; city: string }[];
  people: { id: string; name: string; role: string }[];
}) {
  const [personRoles, setPersonRoles] = useState<string[]>([]);
  const toggleRole = (r: string) =>
    setPersonRoles((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]));
  const peopleOptions = useMemo(
    () =>
      people
        .filter((p) => personRoles.length === 0 || personRoles.includes(p.role))
        .map((p) => ({ value: p.id, label: p.name })),
    [people, personRoles],
  );
  const roleSummary =
    personRoles.length === 0
      ? "Any role"
      : personRoles.length <= 2
        ? personRoles.map((r) => ROLE_LABELS[r as (typeof ROLES)[number]] ?? r).join(", ")
        : `${personRoles.length} selected`;
  // Cities in display order, each with its hubs (a city may have more than one hub).
  const cities = useMemo(() => {
    const byCity = new Map<string, { id: string; name: string }[]>();
    for (const h of hubs) {
      if (!byCity.has(h.city)) byCity.set(h.city, []);
      byCity.get(h.city)!.push({ id: h.id, name: h.name });
    }
    return [...byCity.entries()];
  }, [hubs]);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const label = status === "damaged" ? "broken" : "lost";
  const [fileCount, setFileCount] = useState(0);
  const photo = fileCount > 0;

  const statuses = useMemo(() => new Map(items.map((i) => [i.id, i.status])), [items]);
  const typeOf = useMemo(() => new Map(items.map((i) => [i.id, i.type ?? "sd_card"])), [items]);
  // Power banks are stored as "Power Bank - <number>" (see power-bank-actions.ts), but what's printed
  // on the device (or typed by hand) is usually just the number. Map bare numbers to their full id so
  // those still match here, the same way mobiles are found by IMEI elsewhere in this app.
  const powerBankByNumber = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of items) {
      if (i.type !== "power_bank") continue;
      const m = /^Power Bank - (\d+)$/.exec(i.id);
      if (m) map.set(m[1], i.id);
    }
    return map;
  }, [items]);
  const resolveCode = (line: string) => {
    const trimmed = line.trim();
    return /^\d+$/.test(trimmed) ? (powerBankByNumber.get(trimmed) ?? line) : line;
  };
  const resolveText = (value: string) =>
    value
      .split(/\r?\n/)
      .map(resolveCode)
      .join("\n");
  // Anything not already at the target status can be reported.
  const allowed = useMemo(() => new Set(STATUSES.filter((s) => s !== status)), [status]);
  const results = useMemo(() => classifyScans(resolveText(text), statuses, allowed), [text, statuses, allowed, powerBankByNumber]);
  const ready = results.filter((r) => r.state === "ok").length;
  const duplicate = results.filter((r) => r.state === "duplicate").length;
  const alreadyMarked = results.filter((r) => r.state === "wrong").length;

  function cameraOutcome(code: string): ScanOutcome {
    const r = classifyScans(resolveCode(code), statuses, allowed)[0];
    if (!r || !r.id) return { ok: false, message: "Not found in the inventory" };
    const type = ITEM_TYPE_LABELS[typeOf.get(r.id) ?? "sd_card"];
    if (r.state === "wrong") return { id: r.id, type, ok: false, message: `Already ${label}` };
    return { id: r.id, type, ok: true, message: `Will be marked ${label}` };
  }

  return (
    <details style={{ margin: "4px 0 16px" }}>
      <summary style={{ cursor: "pointer", color: "var(--link-text)", fontWeight: 600 }}>Scan to report {label} ▾</summary>
      <form
        action={reportLostScan}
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
        <input type="hidden" name="status" value={status} />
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
            {ready} unique · {duplicate} duplicate · {alreadyMarked} already {label}
          </span>
        )}
        <input
          name="note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={`Reason (required) — why ${label}`}
          required
          style={{ padding: "10px 12px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.95rem", minHeight: 40 }}
        />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 8 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: "0.72rem", color: "var(--muted-text)" }}>
            Date {label === "lost" ? "lost" : "broken"}
            <input
              type="date"
              name="occurredAt"
              max={new Date().toISOString().slice(0, 10)}
              style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.85rem", background: "var(--background)" }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: "0.72rem", color: "var(--muted-text)" }}>
            City (where it happened)
            <select name="hub" defaultValue="" style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.85rem", background: "var(--background)" }}>
              <option value="">Keep current hub</option>
              {cities.map(([city, cityHubs]) => (
                <optgroup key={city} label={city}>
                  {cityHubs.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: "0.72rem", color: "var(--muted-text)" }}>
            Amount (₹)
            <input
              type="number"
              name="amount"
              min={0}
              placeholder="Item cost"
              style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.85rem", background: "var(--background)" }}
            />
          </label>
        </div>
        <ProofFiles required onCount={setFileCount} />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 8 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: "0.72rem", color: "var(--muted-text)" }}>
            Role(s) (who had it)
            <details name="lost-report-filters" style={{ position: "relative" }}>
              <summary
                aria-label={`Role: ${roleSummary}`}
                style={{
                  listStyle: "none",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  minHeight: 32,
                  padding: "6px 8px",
                  border: "1px solid var(--edge)",
                  borderRadius: 6,
                  background: personRoles.length ? "var(--selected-bg)" : "var(--background)",
                  color: "var(--foreground)",
                  fontSize: "0.85rem",
                  whiteSpace: "nowrap",
                  maxWidth: 220,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {roleSummary}
                <span aria-hidden="true" style={{ fontSize: 10, marginLeft: "auto" }}>▼</span>
              </summary>
              <div
                role="group"
                aria-label="Role(s)"
                style={{
                  position: "absolute",
                  zIndex: 20,
                  top: "calc(100% + 4px)",
                  left: 0,
                  minWidth: 180,
                  maxHeight: 280,
                  overflowY: "auto",
                  padding: 8,
                  background: "var(--background)",
                  color: "var(--foreground)",
                  border: "1px solid var(--edge)",
                  borderRadius: 8,
                  boxShadow: "0 6px 20px rgba(0,0,0,0.15)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
              >
                {ROLES.map((r) => (
                  <label
                    key={r}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      minHeight: 30,
                      padding: "4px 6px",
                      borderRadius: 4,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      fontSize: "0.85rem",
                    }}
                  >
                    <input type="checkbox" checked={personRoles.includes(r)} onChange={() => toggleRole(r)} />
                    {ROLE_LABELS[r]}
                  </label>
                ))}
              </div>
            </details>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: "0.72rem", color: "var(--muted-text)" }}>
            Person(s) who had it
            <MultiSelect
              name="personIds"
              label="Person"
              allLabel="None chosen"
              options={peopleOptions}
              selected={[]}
              searchable
              group="lost-report-filters"
            />
          </label>
        </div>
        <button
          type="submit"
          disabled={ready === 0 || !photo}
          style={{
            alignSelf: "flex-start",
            fontSize: "0.85rem",
            padding: "6px 14px",
            borderRadius: 6,
            border: "1px solid var(--edge)",
            background: ready === 0 || !photo ? "var(--soft-bg)" : "var(--btn-bg)",
            borderColor: ready === 0 || !photo ? "#94a3b8" : "var(--edge)",
            color: "var(--btn-text)",
            cursor: ready === 0 || !photo ? "not-allowed" : "pointer",
          }}
        >
          Report {ready > 0 ? ready : ""} {label}
        </button>
        {ready > 0 && !photo && <span style={{ fontSize: "0.8rem", color: "var(--muted-text)" }}>Add at least one photo or PDF to report.</span>}
      </form>
    </details>
  );
}