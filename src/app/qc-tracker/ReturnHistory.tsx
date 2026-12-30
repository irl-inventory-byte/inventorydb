"use client";

import { useEffect, useState } from "react";
import type { ReturnCycle } from "@/lib/qc-return";
import s from "./tracker.module.css";

const stamp = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium",
});

function HistoryList({ ticket }: { ticket: string }) {
  const [cycles, setCycles] = useState<ReturnCycle[] | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetch(`/api/qc-tracker/returns?ticket=${encodeURIComponent(ticket)}`, { signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error("Return history unavailable");
        const data = await response.json();
        if (!signal.aborted) setCycles(data);
      })
      .catch(() => { if (!signal.aborted) setCycles(null); });
    return () => controller.abort();
  }, [ticket, attempt]);

  if (cycles === undefined) return <span role="status">Loading returns…</span>;
  if (!cycles) return <span role="alert">Could not load returns. <button type="button" onClick={() => {
    setCycles(undefined);
    setAttempt(n => n + 1);
  }}>Retry</button></span>;
  if (!cycles.length) return <span>No rig returns recorded.</span>;
  return <div style={{ minWidth: 210, maxWidth: 360, whiteSpace: "normal", overflowWrap: "anywhere" }}>
    {cycles.map(c => <div key={c.batch} className={s.tkLine} style={{ marginTop: 8 }}>
      <b>Pulled back by: {c.receiver || "Name unavailable"}</b><br />
      {stamp.format(new Date(c.returnedAt))} IST<br />
      {c.reservation ? <>Reservation released{c.team && ` · ${c.team}`}<br /></> : <>
        Returned to {c.team ?? "QC"} · Checkout: {c.checkout}<br />
      </>}
      Rigs: {c.rigs.join(", ")}<br />
      Reason: {c.reason}
    </div>)}
  </div>;
}

export default function ReturnHistory({ ticket, returnedAt }: { ticket: string; returnedAt: string }) {
  const [open, setOpen] = useState(false);
  return <details className={s.disclosure} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Return history</summary>
    {open && <HistoryList key={`${ticket}:${returnedAt}`} ticket={ticket} />}
  </details>;
}
