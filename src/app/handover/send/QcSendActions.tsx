"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ticketTime } from "./ticket-time";
import styles from "../form.module.css";

const WARNING_MS = 30 * 60_000;
const indiaDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", dateStyle: "medium" });

export default function QcSendActions({ cutoff, initialNow, foName }: {
  cutoff: number;
  initialNow: number;
  foName: string;
}) {
  const [now, setNow] = useState(initialNow);
  const readClock = useRef(() => initialNow);
  const valid = Number.isFinite(cutoff);
  const expired = now >= cutoff;
  const warning = now >= cutoff - WARNING_MS;

  useEffect(() => {
    if (!valid) return;
    // Only measure elapsed time locally. The device's calendar can be wrong
    // or change while a ticket is open.
    let offset = initialNow - performance.now();
    readClock.current = () => offset + performance.now();
    let timer: number;
    let sample = 0;
    function refresh() {
      window.clearTimeout(timer);
      const current = readClock.current();
      setNow(current);
      const next = current < cutoff - WARNING_MS ? cutoff - WARNING_MS : cutoff;
      if (next > current) timer = window.setTimeout(refresh, Math.min(next - current, 86_400_000));
    }
    async function resume() {
      if (document.hidden) return;
      refresh();
      // performance.now() can pause during sleep. Keep the current estimate
      // running while offline and ignore responses from earlier resumes.
      const request = ++sample;
      try {
        const serverNow = await ticketTime();
        if (request !== sample || !Number.isFinite(serverNow)) return;
        offset = Math.max(offset, serverNow - performance.now());
        refresh();
      } catch {
        // Retry on reconnect; the server still checks every submission.
      }
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) void resume();
    }
    void resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      ++sample;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [cutoff, initialNow, valid]);

  return (
    <>
      <p role="status" className={warning || !valid ? styles.error : styles.hint}>
        {!valid ? "Check the scheduled reporting date before sending." : (
          <>
            {expired ? <strong>Ticket expired. </strong> : warning && <strong>Ticket expires within 30 minutes. </strong>}
            {expired ? "Cutoff:" : "Send before"} midnight IST at the end of {indiaDate.format(cutoff - 1)}.
          </>
        )}
        {(expired || !valid) && <> See <Link href="/qc-tracker?view=records">Cycle records</Link>.</>}
      </p>
      <div className={styles.actions}>
        <button
          type="submit"
          disabled={expired || !valid}
          style={expired || !valid ? { cursor: "not-allowed", opacity: 0.55 } : undefined}
          onClick={(event) => {
            // A suspended tab can resume with a click before its timer runs.
            const current = readClock.current();
            if (current >= cutoff) {
              event.preventDefault();
              setNow(current);
            }
          }}
        >
          Send items to {foName}
        </button>
        <Link href="/handover/receive">Receive items instead →</Link>
      </div>
    </>
  );
}
