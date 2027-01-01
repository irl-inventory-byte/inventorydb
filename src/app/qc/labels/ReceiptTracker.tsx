"use client";
import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  tracking,
  routeNames,
  time,
  elapsed,
  csvCell,
  type ReceiptRow,
} from "./receipts";
import "./tracker.css";
const tabs = [
  "All handoffs",
  "Awaiting receipt",
  "Over 2 hours",
  "Received",
  "Check history",
];
const tones = ["#192b45", "#885509", "#b33726", "#147247", "#6846a2"];
const palette: Record<string, string> = {
  "QC PENDING": "#fff1ae",
  "QC FAIL": "#ffdedb",
  "RTD RIG": "#dbeaff",
  "QC CHECKOUT": "#d5f4e2",
};
export function ReceiptTracker({
  rows,
  stamp,
  trace,
  autoRefresh,
}: {
  rows: ReceiptRow[];
  stamp: number;
  autoRefresh: boolean;
  trace: (ic: string) => void;
}) {
  const router = useRouter();
  const [refreshing, start] = useTransition();
  // Only the read-only monitor polls. Avoid refreshing an operator's page mid-dispatch.
  useEffect(() => {
    if (!autoRefresh || refreshing) return;
    function refreshIfDue() {
      if (!document.hidden && Date.now() - stamp >= 60000)
        start(() => router.refresh());
    }
    const timer = setInterval(refreshIfDue, 60000);
    document.addEventListener("visibilitychange", refreshIfDue);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfDue);
    };
  }, [autoRefresh, refreshing, router, stamp]);
  const [filter, select] = useState(0),
    [search, find] = useState(""),
    [route, change] = useState(""),
    [limit, more] = useState(10);
  const groups = useMemo(
    () => tracking(rows, stamp, route, search),
    [rows, stamp, route, search],
  );
  const view = groups[filter];
  function download() {
    const lines = [
      [
        "IC number",
        "Route",
        "Origin",
        "Sender",
        "Expected recipient",
        "Label",
        "Sent IST",
        "Receipt status",
        "Received by",
        "Received IST",
        "Elapsed",
        "FO / IFO on label",
        "Checkout location",
      ],
      ...view.map((r) => [
        "IC-" + r.ic,
        r.route,
        r.officer ? "Bangalore" : r.city,
        r.sender,
        r.recipient,
        r.label,
        time(r.at),
        r.status,
        r.end ? r.receivedBy || "" : "",
        r.end ? time(r.end) : "",
        r.rank === 1 ? "" : elapsed((r.end ?? stamp) - r.at),
        r.officer,
        r.officer ? r.city : "",
      ]),
    ];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob(
        [
          "\ufeff",
          lines.map((line) => line.map(csvCell).join(",")).join("\r\n"),
        ],
        { type: "text/csv;charset=utf-8" },
      ),
    );
    a.download = "qc-receipts.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  return (
    <section
      id="receipt-tracker"
      className="rt-wrap qh-panel"
      aria-label="Receipt tracker"
    >
      <header>
        <div>
          <h2>Receipt tracker</h2>
          <p>
            Latest 5,000 labelled handoffs · As of {time(stamp)} IST
            {autoRefresh && " · Refreshes every minute"}
          </p>
        </div>
        <div className="tools">
          <button
            disabled={refreshing}
            onClick={() => start(() => router.refresh())}
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
          <button className="solid" disabled={!view.length} onClick={download}>
            Export CSV
          </button>
        </div>
      </header>
      <div className="metrics">
        {tabs.map((name, i) =>
          i === 4 && !groups[i].length && filter !== 4 ? null : (
            <button
              key={name}
              aria-pressed={filter === i}
              style={{ color: tones[i] }}
              onClick={() => {
                select(i);
                more(10);
              }}
            >
              <span>{name}</span>
              <strong>{groups[i].length}</strong>
            </button>
          ),
        )}
      </div>
      <div className="tools opts">
        <label>
          <input
            type="search"
            aria-label="Search receipts"
            placeholder="IC number, name or city"
            value={search}
            onChange={(e) => {
              find(e.target.value);
              more(10);
            }}
          />
        </label>
        <select
          aria-label="Handoff route"
          value={route}
          onChange={(e) => {
            change(e.target.value);
            more(10);
          }}
        >
          <option value="">All routes</option>
          {routeNames.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <small>Over 2 hours is included in awaiting receipt.</small>
      </div>
      {!!groups[4].length && (
        <p>
          Check history: the movement changed or no matching receipt could be
          verified. These are counted separately.
        </p>
      )}
      <div className="list">
        <div className="line headings">
          <span>IC history</span>
          <span>Route & label</span>
          <span>Sender → Recipient</span>
          <span>Sent (IST)</span>
          <span>Receipt status</span>
          <span>Elapsed</span>
          <span>Received by (IST)</span>
        </div>
        {view.slice(0, limit).map((r) => (
          <div key={r.id} className="line">
            <button
              aria-label={`View history for IC-${r.ic}`}
              onClick={() => trace(r.ic)}
            >
              IC-{r.ic}
            </button>
            <div className="route">
              {r.route}
              <span style={{ background: palette[r.label] }}>{r.label}</span>
            </div>
            <div>
              {r.sender} → {r.recipient}
              <small>{r.officer && `${r.officer} · `}{r.city}</small>
            </div>
            <div>
              <em>Sent </em>
              {time(r.at)}
            </div>
            <strong style={{ color: tones[[2, 4, 1, 3][r.rank]] }}>
              {r.status}
            </strong>
            <div>
              <em>Elapsed </em>
              {r.rank === 1 ? "—" : elapsed((r.end ?? stamp) - r.at)}
            </div>
            <div>
              {r.end ? (
                <>
                  <em>Received by </em>
                  {r.receivedBy || "Unknown"}
                  <small>{time(r.end)}</small>
                </>
              ) : (
                "—"
              )}
            </div>
          </div>
        ))}
        {!view.length && (
          <p className="empty">
            {rows.length
              ? "No handoffs match these filters."
              : "No labelled handoffs yet. Saved sends will appear here."}
          </p>
        )}
      </div>
      <footer>
        Showing {Math.min(view.length, limit)} of {view.length} · Reprints do
        not add handoffs.{" "}
        {limit < view.length && (
          <button onClick={() => more(limit + 25)}>Show more</button>
        )}
      </footer>
    </section>
  );
}
