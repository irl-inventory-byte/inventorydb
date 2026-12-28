'use client';

import Link from 'next/link';
import { useState } from 'react';
import { pullBack } from './actions';
import RigSelection from './RigSelection';
import s from './tracker.module.css';

type Props = {
  rigs: string[]; team: 'im' | 'qc'; booking: string; batch: string;
  version: string; reassign: boolean; allowReturn: boolean; fo: string; hub: string;
};

export default function RigActions({rigs, team, booking, batch, version, reassign, allowReturn, fo, hub}: Props) {
  const [selected, setSelected] = useState('');
  const receive = !!batch && team === 'im';
  return <div className={s.rigActions}>
    <span className={s.rigCaption}>{rigs.length} {rigs.length === 1 ? 'rig' : 'rigs'} {batch ? 'with FO' : 'reserved'}</span>
    {rigs.map(id => <div key={id} className={s.rigRow}>
      <strong>{id}</strong>
      {reassign && /^IC-\d+$/.test(id) && <Link className={s.rigMove} aria-label={`Reassign rig ${id}`}
        href={`/qc-tracker?view=${team}&move=${encodeURIComponent(id)}`}>Reassign</Link>}
      {allowReturn && (receive ? <Link className={s.rigPull} aria-label={`Pull back ${id} via Receive`}
        href={`/handover/receive?${new URLSearchParams({pullBack: booking, checkout: batch, rig: id})}`}>Pull back</Link>
        : <button className={s.rigPull} type="button" aria-label={`Pull back ${id}`} aria-expanded={selected === id}
            onClick={() => setSelected(selected === id ? '' : id)}>Pull back</button>)}
    </div>)}
    {allowReturn && !receive && <form key={selected} hidden={!selected} data-ticket-action="pullBack" action={pullBack} className={s.rigConfirm}>
      <input type="hidden" name="id" value={booking} />
      <input type="hidden" name="from" value={team} />
      <input type="hidden" name={batch ? 'returnVersion' : 'allocationVersion'} value={version} />
      <RigSelection rigs={rigs} issued={!!batch} initial={selected} />
      {batch && <label><input type="checkbox" name="physicalReturn" value="yes" required /> I received the selected rigs from {fo} at {hub} for QC.</label>}
      <input name="reason" aria-label="Reason for pulling back" required maxLength={300} placeholder="Reason for pulling back" className={s.input} />
      <div className={s.row}>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} onClick={() => setSelected('')}>Cancel</button>
        <button className={`${s.btn} ${s.danger} ${s.sm}`}>{batch ? 'Return selected rigs to QC' : 'Pull back selected rigs'}</button>
      </div>
    </form>}
  </div>;
}
