"use client";

import { useSearchParams } from "next/navigation";
import type { ItemType } from "@/lib/access";
import { formatIst } from "@/lib/time";
import styles from "../../admin/admin.module.css";

export type HistoryRow = {
  key: string;
  when: string;
  action: string;
  from: string;
  to: string;
  hub: string;
  status: string;
  by: string;
  note: string;
};

export default function ItemHistory({ rows, type }: { rows: HistoryRow[]; type: ItemType }) {
  // The server already resolved the item and sorted its events and audits oldest first.
  // Change only the order of these rows, without requesting another item page.
  const sortAsc = useSearchParams().get("sort") === "asc";
  const sortedHistory = sortAsc ? rows : [...rows].reverse();
  function sort(ascending: boolean) {
    if (ascending === sortAsc) return;
    const url = new URL(window.location.href);
    url.searchParams.set("type", type);
    if (ascending) url.searchParams.set("sort", "asc");
    else url.searchParams.delete("sort");
    window.history.pushState(null, "", url);
  }

  const sortChip = (on: boolean) => ({
    padding: "5px 12px",
    borderRadius: 999,
    border: "1px solid var(--edge)",
    background: on ? "var(--btn-bg)" : "var(--background)",
    color: on ? "var(--btn-text)" : "var(--secondary)",
    cursor: "pointer",
    fontFamily: "inherit",
    fontWeight: on ? 700 : 500,
    fontSize: "0.82rem",
  });

  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ margin: 0 }}>History</h2>
        {rows.length > 1 && (
          <div role="group" aria-label="Sort history" style={{ display: "flex", gap: 6 }}>
            <button type="button" onClick={() => sort(false)} aria-pressed={!sortAsc} style={sortChip(!sortAsc)}>
              Newest first
            </button>
            <button type="button" onClick={() => sort(true)} aria-pressed={sortAsc} style={sortChip(sortAsc)}>
              Oldest first
            </button>
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className={styles.muted}>No events yet. History starts with the first handover, correction or audit.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>When</th>
              <th>Action</th>
              <th>From → To</th>
              <th>Hub</th>
              <th>Status</th>
              <th>By</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {sortedHistory.map((r) => (
              <tr key={r.key}>
                <td>{formatIst(r.when)} IST</td>
                <td>{r.action}</td>
                <td>
                  {r.from} → {r.to}
                </td>
                <td>{r.hub}</td>
                <td>{r.status}</td>
                <td>{r.by}</td>
                <td>{r.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
