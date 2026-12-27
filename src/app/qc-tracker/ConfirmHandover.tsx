'use client';

import { useActionState } from 'react';
import { saveTicket } from './actions';
import OnceButton from './OnceButton';
import s from './tracker.module.css';

export default function ConfirmHandover({id, name, foId, issuedAt, batch}: {
  id: string; name: string; foId: string; issuedAt: string; batch: string;
}) {
  const [result, confirm] = useActionState(async (_: string, data: FormData) => {
    const reply = await saveTicket('imStep', data);
    return reply.message;
  }, '');
  return <form action={confirm} className={s.tkForm}>
    <input type="hidden" name="step" value="confirm_handover" />
    <input type="hidden" name="id" value={id} />
    <input type="hidden" name="foId" value={foId} />
    <input type="hidden" name="issuedAt" value={issuedAt} />
    <input type="hidden" name="batch" value={batch} />
    <span className={s.muted}>Confirm only after {name} has received the assets.</span>
    <OnceButton className={s.tkBtn} confirm={`Have you physically handed the assets to ${name}? This will not send them again.`}>Assets handover</OnceButton>
    {result && <span role="status">{result}</span>}
  </form>;
}
