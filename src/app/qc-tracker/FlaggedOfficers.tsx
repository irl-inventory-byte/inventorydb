'use client';

import { minuteSeconds } from "./TimeColumns";
import { useState } from 'react';
import s from './tracker.module.css';

const PAGE_SIZE = 10;
type Officer = { name: string; times: number; avg: number; ops: string };

export default function FlaggedOfficers({ rows }: { rows: Officer[] }) {
  const [selected, setSelected] = useState(1);
  if (!rows.length) return null;
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const page = Math.min(selected, pages);
  const start = (page - 1) * PAGE_SIZE;
  const visible = rows.slice(start, start + PAGE_SIZE);
  return (
    <div className={s.tableWrap}>
      <table className={`${s.table} ${s.flaggedTable}`} aria-label="Flagged FOs in the last 7 days">
        <thead><tr>
          <th scope="col">#</th><th scope="col">FO name</th><th scope="col">Times late</th>
          <th scope="col">Avg. delay</th><th scope="col">Ops in-charge</th>
        </tr></thead>
        <tbody>{visible.map((row, i) => (
          <tr key={start + i}>
            <td>{start + i + 1}</td><td><strong>{row.name}</strong></td>
            <td>{row.times}</td><td>{minuteSeconds(row.avg)}</td><td>{row.ops}</td>
          </tr>
        ))}</tbody>
      </table>
      <nav className={s.flaggedPager} aria-label="Flagged FO pages">
        <span aria-live="polite">{start + 1}–{start + visible.length} of {rows.length} FOs · Page {page} of {pages}</span>
        {pages > 1 && <div>
          <button type="button" className={`${s.btn} ${s.ghost}`} disabled={page === 1} onClick={() => setSelected(page - 1)}>Previous</button>
          <button type="button" className={`${s.btn} ${s.ghost}`} disabled={page === pages} onClick={() => setSelected(page + 1)}>Next</button>
        </div>}
      </nav>
    </div>
  );
}
