'use client';

import { useState, useTransition } from 'react';
import { rejectPhoto, verifyPhoto } from './verify';
import t from './trip.module.css';

export default function ApprovePhoto({id, slot, url, role, canReject}: {
  id:string; slot:string; url:string; role?:string; canReject?:boolean;
}) {
  const [error, setError] = useState('');
  const [reason, setReason] = useState<string | null>(null);
  const [pending, start] = useTransition();
  function save() {
    setError('');
    start(async () => {
      try {
        if (reason !== null && canReject) setError(await rejectPhoto(id, slot, url, reason));
        else if (reason === null && role) setError(await verifyPhoto(id, slot, url, role === 'finalOwner' ? 'owner' : role));
      } catch { setError('Unable to confirm the review. Refresh and check the photo.'); }
    });
  }
  return <span className={t.reviewActions}>
    {reason === null ? <>
      {role && <button type="button" className={t.light} disabled={pending} onClick={save}>
        {pending ? 'Saving…' : `Approve as ${role === 'finalOwner' ? 'owner' : role === 'owner' ? 'event owner' : 'reviewer'}`}
      </button>}
      {canReject && <button type="button" className={`${t.light} ${t.reject}`} disabled={pending}
        onClick={() => { setError(''); setReason(''); }}>Reject photo</button>}
    </> : <>
      <label>Reason for rejection
        <textarea autoFocus required rows={3} maxLength={500} value={reason} disabled={pending}
          placeholder="What is wrong with this photo?" onChange={e => setReason(e.target.value)} />
      </label>
      <button type="button" className={`${t.light} ${t.reject}`} disabled={pending || !reason.trim()} onClick={save}>
        {pending ? 'Saving…' : 'Confirm rejection'}
      </button>
      <button type="button" className={t.light} disabled={pending} onClick={() => { setReason(null); setError(''); }}>Cancel</button>
    </>}
    {error && <span role="alert">{error}</span>}
  </span>;
}
