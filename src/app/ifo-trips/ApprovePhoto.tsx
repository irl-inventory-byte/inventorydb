'use client';

import { useState, useTransition } from 'react';
import { verifyPhoto } from './verify';
import t from './trip.module.css';

export default function ApprovePhoto({id, slot, url, role}: {id:string; slot:string; url:string; role:string}) {
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  return <>
    <button type="button" className={t.light} disabled={pending} onClick={() => start(async () => {
      setError('');
      try { setError(await verifyPhoto(id, slot, url, role === 'finalOwner' ? 'owner' : role)); }
      catch { setError('Unable to confirm approval. Refresh and check the photo.'); }
    })}>{pending ? 'Saving…' : `Approve as ${role === 'finalOwner' ? 'owner' : role === 'owner' ? 'event owner' : 'reviewer'}`}</button>
    {error && <span role="alert">{error}</span>}
  </>;
}
