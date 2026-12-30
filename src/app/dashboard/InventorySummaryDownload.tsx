"use client";

import { useState } from "react";
import DownloadExcel from "../item-status/DownloadExcel";
import styles from "./dashboard.module.css";

export default function InventorySummaryDownload({ dates }: { dates: string[] | null }) {
  const [chosen, setChosen] = useState("");
  const day = chosen || dates?.[0];
  const missing = chosen && dates && !dates.includes(chosen);
  return (
    <section className={styles.inventoryExport} aria-labelledby="inventory-summary-title">
      <div>
        <h2 id="inventory-summary-title">Daily inventory summary</h2>
        <p className={styles.subtitle}>All cities and asset types, grouped by item status ID.</p>
      </div>
      {!dates ? (
        <p role="alert" className={styles.muted}>Couldn’t load saved dates. Refresh the dashboard to retry.</p>
      ) : !dates.length ? (
        <p role="status" className={styles.muted}>No inventory snapshots saved yet.</p>
      ) : (
        <div className={styles.exportControls}>
          <label>
            Date (IST)
            <select value={day} onChange={e => setChosen(e.target.value)}>
              {missing && <option disabled value={chosen}>Select a saved date</option>}
              {dates.map(date => <option key={date} value={date}>{date}</option>)}
            </select>
          </label>
          {!missing && day && (
            <DownloadExcel key={day}
              href={`/api/inventory-status/daily?format=summary&day=${encodeURIComponent(day)}`}
              label="Download Excel"
              style={{border:"1px solid var(--series-1)", borderRadius:10, minHeight:44, padding:"8px 14px"}}
            />
          )}
        </div>
      )}
    </section>
  );
}
