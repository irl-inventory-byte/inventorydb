'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import s from './tracker.module.css';

export default function IssuedTicket({ ticket, children }: {ticket: string; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [ticket]);
  return <dialog ref={ref} className={s.issuedDialog} aria-labelledby="issued-heading" onClose={() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('ticket') !== ticket) return;
    url.searchParams.delete('ticket');
    url.searchParams.delete('ok');
    url.hash = `im-${ticket}`;
    window.history.replaceState(null, '', url);
    const card = document.getElementById(`im-${ticket}`);
    card?.scrollIntoView({block:'center'});
    card?.focus({preventScroll:true});
  }}>
    <div className={s.issuedContent}>
      <h2 id="issued-heading">Assets issued</h2>
      {children}
      <button type="button" className={s.tkGhost} onClick={() => ref.current?.close()}>Back to ticket</button>
    </div>
  </dialog>;
}
