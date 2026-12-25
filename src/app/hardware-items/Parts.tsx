"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import styles from "../admin/admin.module.css";
import css from "./parts.module.css";

const columns = ["Serial Number", "PART NAME", "Threshold", "MOQ (Order Quantity)", "Last Update"];
export default function Parts({ rows, failed }: { rows: string[][]; failed: boolean }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), 60000);
    return () => clearInterval(timer);
  }, [router]);
  if (failed) return <p role="alert">Could not read Master tracker. Check sheet access and column headings. Retrying in one minute.</p>;
  const term = query.trim().toLowerCase();
  const visible = rows.filter(row => !term || row.slice(0, 2).some(v => v.toLowerCase().includes(term)));
  return <>
    <div className={css.tools}>
      <input className={css.search} type="search" aria-label="Search by serial number or part name" placeholder="Search by serial number or part name" value={query} onChange={e => setQuery(e.target.value)} />
      <span className={styles.muted} aria-live="polite">
        {term ? `${visible.length} of ${rows.length} rows` : `${rows.length} rows`}
      </span>
    </div>
    <table className={`${styles.table} ${css.parts}`} aria-label="Hardware Items">
      <thead><tr>{columns.map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
      <tbody>{visible.map((row, i) => <tr key={i} className={/^\d+$/.test(row[0].trim()) ? css.section : undefined}>
        {row.map((value, j) => <td key={j} data-label={columns[j]}>{value}</td>)}
      </tr>)}</tbody>
    </table>
    {!visible.length && <p role="status">{rows.length ? "No matching parts." : "Master tracker has no items."}</p>}
  </>;
}
