"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ITEM_TYPE_LABELS, QC_LABELS, STATUS_LABELS } from "@/lib/labels";
import { classifyScans, type ScanState } from "@/lib/scan";
import { OUT_STATUSES, type Status } from "@/lib/schema";
import CameraScanButton, { appendLine, type ScanOutcome } from "../CameraScanButton";
import { TypeBadge, TypeCounts } from "../ItemTypeBadge";
import styles from "./scanbox.module.css";

// What each action accepts: sending needs stock, receiving needs a card that is out.
const ALLOWED = {
  send: new Set<string>(["in_stock"]),
  receive: new Set<string>(OUT_STATUSES),
};
const WRONG_HINT = { send: "not in stock, can't be sent", receive: "not waiting to be received" };

// A scanned item in any of these statuses gets a distinct, unmissable warning instead of the usual
// wrong-status message, since this is not just "not ready to send/receive" — it's missing, broken or
// out of service, and whoever scanned it should know that clearly.
const CRITICAL: Record<string, string> = {
  lost: "⚠ LOST — this item can't be found. Location is unknown.",
  damaged: "⚠ BROKEN — physically damaged and unusable.",
  retired: "⚠ RETIRED — out of service.",
};

const MARK: Record<ScanState, string> = { ok: "✓", wrong: "✕", unknown: "✕", duplicate: "•" };

/**
 * The scan box. It keeps the cursor here, treats a Tab after a scan like Enter (some scanners send
 * Tab), and shows every scanned line as it arrives so a problem with the scanner or a code is visible
 * before anything is saved.
 */
export default function ScanBox({
  id,
  items,
  mode,
  rows = 8,
  hub,
  hubNames = {},
  allowed,
  autoFocus = true,
  injected,
  initialText = "",
  unknownHint,
}: {
  id: string;
  items: { id: string; status: Status; hub: string; type?: string; qc?: string; note?: string; confirmReceipt?: boolean; aliases?: string[] }[];
  mode: "send" | "receive";
  allowed?: readonly string[]; // send only: statuses that can be sent, instead of "in stock" (QC / hardware teams)
  rows?: number;
  hub?: string; // receive only: the hub chosen in "Receiving at"
  hubNames?: Record<string, string>;
  autoFocus?: boolean; // false when something else on the page (e.g. a batch code field) should get focus first
  injected?: { ids: string[]; nonce: number }; // ids to add from elsewhere on the page (e.g. a scanned batch receipt)
  initialText?: string; // filled in already (e.g. the rigs of a QC checkout booking)
  unknownHint?: string; // said instead of "not found in the inventory"
}) {
  const [text, setText] = useState(initialText);
  const [focused, setFocused] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
    // Only on mount: this reflects where focus should start, not a live sync.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cards found by a batch lookup are added like scans, skipping ones already in the box. Adjusted during
  // render (not in an effect): each lookup bumps `nonce`, and noticing it changed here, once, is the
  // recommended way to react to it without an extra render-then-effect round trip.
  const [seenNonce, setSeenNonce] = useState(injected?.nonce ?? 0);
  if (injected && injected.nonce !== seenNonce) {
    setSeenNonce(injected.nonce);
    const already = new Set(
      text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const toAdd = injected.ids.filter((id) => !already.has(id));
    if (toAdd.length > 0) {
      const base = text.trim();
      setText(base ? `${base}\n${toAdd.join("\n")}\n` : `${toAdd.join("\n")}\n`);
    }
  }

  const confirmIds = useMemo(() => new Set(items.filter(i => mode === "send" && i.confirmReceipt).map(i => i.id)), [items, mode]);
  const statuses = useMemo(() => new Map<string, string>(items.map((i) => [i.id, i.status])), [items]);
  const results = useMemo(() => {
    const placeOf = new Map(items.map((i) => [i.id, i.hub]));
    const accepts = allowed ? new Set<string>(allowed) : ALLOWED[mode];
    // Mobiles: found by an IMEI in the QR code ("IMEI1 - IMEI2"), the Asset Tag or the Serial.
    const phones = new Map(items.filter((i) => i.type === "mobile").map((i) => [i.id, i.aliases ?? []]));
    return classifyScans(text, statuses, accepts, phones).map((r) => {
      // Say so before submitting when a card is at a different hub than the one chosen: a card sent to a
      // hub must be received there, and cards must be in stock at the hub they are sent from.
      const sentTo = r.id ? placeOf.get(r.id) : undefined;
      if (r.id && confirmIds.has(r.id) && r.state === "wrong") r.state = "ok";
      const elsewhere = mode === "send" || r.status === "pending";
      if (hub && r.state === "ok" && elsewhere && sentTo && sentTo !== hub) {
        return { ...r, state: "wrong" as ScanState, sentTo };
      }
      return { ...r, sentTo: undefined };
    });
  }, [text, statuses, items, mode, hub, allowed, confirmIds]);
  // A rig's latest QC result, shown next to it so the rig route is clear while scanning.
  const qcOf = useMemo(
    () =>
      new Map(
        items
          .filter((i) => i.note || i.qc)
          .map((i) => [i.id, i.note ?? `QC: ${QC_LABELS[i.qc!] ?? i.qc}`])
      ),
    [items]
  );
  // Cards split into two or more physically tagged pieces (e.g. "SD-5381D1CDE0AL-D1" and
  // "SD-5381D1CDE0AL-D2" — same base serial, trailing "-D<number>"). When more than one piece of the
  // same card shows up among the current scans, each is flagged "(duplicate)" in its status line below
  // so it's clear they're siblings, not two unrelated cards. See also dashboard/page.tsx's "Duplicate
  // cards" tile, which counts the same thing across the whole inventory.
  const splitFamilyIds = useMemo(() => {
    const baseOf = (id: string) => id.replace(/-D\d+$/i, "");
    const byBase = new Map<string, Set<string>>();
    for (const r of results) {
      if (!r.id) continue;
      const base = baseOf(r.id);
      if (base === r.id) continue; // no "-D<number>" suffix
      if (!byBase.has(base)) byBase.set(base, new Set());
      byBase.get(base)!.add(r.id);
    }
    const flagged = new Set<string>();
    for (const ids of byBase.values()) if (ids.size > 1) for (const id of ids) flagged.add(id);
    return flagged;
  }, [results]);

  const ok = results.filter((r) => r.state === "ok").length;
  // SD card or Rig for each matched item, so mixed batches are easy to check.
  const typeOf = useMemo(() => new Map(items.map((i) => [i.id, i.type ?? "sd_card"])), [items]);
  const okTypes = results.filter((r) => r.state === "ok" && r.id).map((r) => typeOf.get(r.id!));
  const problems = results.filter((r) => r.state === "wrong" || r.state === "unknown").length;

  // What the camera screen shows for one code, with the same checks as the list below.
  function cameraOutcome(code: string): ScanOutcome {
    const accepts = allowed ? new Set<string>(allowed) : ALLOWED[mode];
    const phones = new Map(items.filter((i) => i.type === "mobile").map((i) => [i.id, i.aliases ?? []]));
    const r = classifyScans(code, statuses, accepts, phones)[0];
    if (!r || !r.id || r.state === "unknown") return { ok: false, message: "Not found in the inventory" };
    const item = items.find((i) => i.id === r.id);
    const type = ITEM_TYPE_LABELS[item?.type ?? "sd_card"] ?? item?.type;
    const statusText = STATUS_LABELS[r.status as Status] ?? r.status ?? "";
    if (r.status && CRITICAL[r.status]) return { id: r.id, type, ok: false, message: CRITICAL[r.status] };
    if (confirmIds.has(r.id) && item?.hub === hub) return {id:r.id,type,ok:true,message:"Confirm receipt before sending to FO"};
    if (r.state === "wrong") return { id: r.id, type, ok: false, message: `${statusText}: ${WRONG_HINT[mode]}` };
    const elsewhere = mode === "send" || r.status === "pending";
    if (hub && elsewhere && item?.hub && item.hub !== hub) {
      const at = hubNames[item.hub] ?? item.hub;
      return {
        id: r.id,
        type,
        ok: false,
        message: mode === "send" ? `At ${at}: choose that hub in "Sending from"` : `Sent to ${at}: switch "Receiving at"`,
      };
    }
    return { id: r.id, type, ok: true, message: `${mode === "send" ? "Ready to send" : "Ready to receive"} · ${statusText}` };
  }

  return (
    <div className={styles.box}>
      <div className={styles.top}>
        <div className={`${styles.state} ${focused ? styles.stateOn : ""}`} aria-live="polite">
          {focused ? "Ready to scan" : "Click the box below before scanning"}
        </div>
        <CameraScanButton
          onScan={(code) => {
            setText((t) => appendLine(t, code));
            return cameraOutcome(code);
          }}
        />
      </div>
      <textarea
        id={id}
        ref={ref}
        name="scanned"
        rows={rows}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          // A scanner that ends with Tab would move focus away. Keep it here and start a new line.
          if (e.key === "Tab" && !e.shiftKey && text.trim() !== "") {
            e.preventDefault();
            setText((t) => (t.endsWith("\n") ? t : `${t}\n`));
          }
        }}
        placeholder="Scan items here. Each code should appear on its own line."
        className={styles.textarea}
        spellCheck={false}
        autoComplete="off"
      />

      {results.map(r => r.id && confirmIds.has(r.id) && r.state === "ok" && (
        <label key={`${hub}:${r.id}`} style={{display:"flex",alignItems:"center",gap:8,minHeight:44,overflowWrap:"anywhere"}}>
          <input type="checkbox" name="confirmReceipt" value={r.id} required />
          I physically received {r.id} at {hubNames[hub ?? ""] ?? hub}. Record receipt before sending to the FO or IFO.
        </label>
      ))}
      {results.length > 0 && (
        <div className={styles.summary}>
          <strong>{results.length}</strong> scanned · <strong>{ok}</strong> ready
          {problems > 0 && <span className={styles.bad}> · {problems} problem(s)</span>}
          {okTypes.length > 0 && (
            <span style={{ marginLeft: 10 }}>
              <TypeCounts types={okTypes} />
            </span>
          )}
          <button type="button" className={styles.clear} onClick={() => setText("")}>
            Clear
          </button>
        </div>
      )}
      {results.some((r) => r.id && r.id !== r.code) && (
        <p className={styles.caseNote}>
          Some codes arrived in a different letter case, so Caps Lock may be on. They were matched anyway.
        </p>
      )}
      {results.length > 0 && (
        <ul className={styles.list} aria-label="Scanned items">
          {[...results].reverse().map((r, i) => {
            const critical = r.status && CRITICAL[r.status];
            return (
              <li
                key={`${r.code}-${i}`}
                className={critical ? styles.critical : r.state === "ok" ? styles.ok : r.state === "duplicate" ? styles.dup : styles.bad}
              >
                <span aria-hidden>{critical ? "⚠" : MARK[r.state]}</span>
                {r.id && typeOf.has(r.id) && <TypeBadge type={typeOf.get(r.id)} />}
                <code>{r.id ?? r.code}</code>
                <span className={styles.msg}>
                  {critical && CRITICAL[r.status!]}
                  {!critical && r.state === "ok" && (STATUS_LABELS[r.status as Status] ?? r.status)}
                  {!critical && r.state === "ok" && r.id && splitFamilyIds.has(r.id) && " (duplicate)"}
                  {!critical && r.id && qcOf.has(r.id) && ` · ${qcOf.get(r.id)}`}
                  {!critical &&
                    r.state === "wrong" &&
                    (r.sentTo
                      ? mode === "send"
                        ? `at ${hubNames[r.sentTo] ?? r.sentTo}: choose that hub in "Sending from"`
                        : `sent to ${hubNames[r.sentTo] ?? r.sentTo}: switch "Receiving at" to that hub`
                      : `${STATUS_LABELS[r.status as Status] ?? r.status}: ${WRONG_HINT[mode]}`)}
                  {!critical && r.state === "unknown" && (unknownHint ?? `not found in the inventory (${r.code.length} characters): ${r.code}`)}
                  {!critical && r.state === "duplicate" && "scanned twice, counted once"}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}