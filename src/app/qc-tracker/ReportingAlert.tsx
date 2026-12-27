'use client';

import { useEffect, useState } from 'react';
import { reportingUpdate } from './reporting-update';
import type { reportingList } from './reporting-list';
import s from './tracker.module.css';

type Snapshot = ReturnType<typeof reportingList>;
const clock = new Intl.DateTimeFormat('en-IN', {timeZone:'Asia/Kolkata', hour:'numeric', minute:'2-digit', hour12:true});

export function dueVisits(snapshot: Snapshot, now: number) {
  return snapshot.visits.filter(v => v.at > now && v.at - now < 30 * 60_000);
}

export default function ReportingAlert({team, initial, account}: {
  team:'qc'|'im'; initial: Snapshot; account: string;
}) {
  const storageKey = `reporting-alert:${account}:${team}`;
  const [dismissed, setDismissed] = useState<string[] | null>(null);
  const [extra, setExtra] = useState<Snapshot>();
  const sample = extra && extra.now > initial.now ? extra : initial;
  const [now, setNow] = useState(sample.now);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      setDismissed(Array.isArray(saved) ? saved : []);
    } catch { setDismissed([]); }
  }, [storageKey]);

  useEffect(() => {
    const offset = sample.now - performance.now();
    const tick = () => { if (!document.hidden) setNow(offset + performance.now()); };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [sample.now]);

  useEffect(() => {
    let active = true, busy = false;
    async function sync() {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const next = await reportingUpdate(team);
        if (active) setExtra(next);
      } catch { /* Retry on the next interval. */ }
      finally { busy = false; }
    }
    // Normal queue updates supply fresh props. Only poll separately if those stop.
    const timer = window.setInterval(sync, 25_000);
    document.addEventListener('visibilitychange', sync);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', sync); };
  }, [team, initial.now]);

  const due = dueVisits(sample, Math.max(now, sample.now));
  if (!due.length || !dismissed) return null;
  const open = due.some(v => !dismissed.includes(v.key));
  function toggle() {
    const keys = open ? due.map(v => v.key) : [];
    setDismissed(keys);
    try { sessionStorage.setItem(storageKey, JSON.stringify(keys)); } catch { /* Local state still works. */ }
  }
  return <>
    <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} aria-expanded={open} onClick={toggle}>Reporting soon ({due.length})</button>
    {open && <aside className={s.reportPopup} aria-label="FO reporting reminder">
      <div className={s.reportHeader}>
        <strong role="status">Reporting in under 30 min ({due.length})</strong>
        <button type="button" onClick={toggle} aria-label="Dismiss reporting reminder">×</button>
      </div>
      <ul>{due.map(v => <li key={v.key}>
        <div><strong>{v.name}</strong><b>{v.at - now < 60000 ? 'Under 1 min' : `${Math.ceil((v.at-now)/60000)} min`}</b></div>
        <span>{clock.format(v.at)} IST · {v.hub}{v.business && ` · ${v.business}`}</span>
        <span>{v.rigs ? `${v.rigs} rig${v.rigs === 1 ? '' : 's'} · ${v.ready ? 'Ready' : 'Not ready'}` : 'Items only'}</span>
      </li>)}</ul>
      <button type="button" onClick={toggle} className={s.tkGhost}>Dismiss</button>
    </aside>}
  </>;
}
