'use client';

import Link from 'next/link';
import { Fragment, useState } from 'react';
import { assignReturnedRig, pullBack, replaceReservedRig } from './actions';
import { PrepDialog, QcPrepButtons } from './TicketQueue';
import IcNumber from './IcNumber';
import RigSelection from './RigSelection';
import RigCountEdit from './RigCountEdit';
import s from './tracker.module.css';

type Props = {
  rigs: string[]; team: 'im' | 'qc'; booking: string; batch: string;
  version: string; reassign: boolean; allowReturn: boolean; fo: string; hub: string;
  slots?: {id: string; returned?: string; next?: string; team?: 'QC' | 'IM'}[];
  swapVersion?: string;
  bookedCount?: number;
};

export default function RigActions({rigs, team, booking, batch, version, reassign, allowReturn, fo, hub, slots, swapVersion, bookedCount}: Props) {
  const [selected, setSelected] = useState('');
  const [editing, setEditing] = useState('');
  const receive = !!batch && team === 'im';
  const missing = slots?.filter(slot => slot.returned && !slot.next).length ?? 0;
  return <div className={s.rigActions}>
    <span className={s.rigCaption}>{rigs.length ? `${rigs.length} ${rigs.length === 1 ? 'rig' : 'rigs'} ${batch ? 'with FO' : 'reserved'}` : 'No original rigs remaining'}</span>
    {(slots ?? rigs.map(id => ({id, returned:'', next:'', team:undefined}))).map(({id,returned,next,team:source}, index) => returned ?
    <div key={returned} id={`pullback-${booking}-${returned}`} className={s.rigRow}>
      <strong>{next ? `${id} → ${next} · Reserved` : `${id} · Pulled back${source ? ` by ${source}` : ''}`}</strong>
      {swapVersion && <PrepDialog quick prepared reassign replacement={!!next} returnedRig={id} name={fo} id={`return:${returned}`}>
        <form data-ticket-action="assignReturnedRig" action={assignReturnedRig} className={s.tkForm}>
          <input type="hidden" name="id" value={booking} />
          <input type="hidden" name="from" value={team} />
          <input type="hidden" name="returned" value={returned} />
          <input type="hidden" name="version" value={swapVersion} />
          <strong>{fo} · {hub}</strong>
          <span>Replace {next || id} with</span>
          <IcNumber id="" number={index + 1} required autoFocus />
          <span className={s.small}>IM will issue the replacement. Other rigs stay unchanged.</span>
          <QcPrepButtons started reassign />
        </form>
      </PrepDialog>}
      {next && allowReturn && !batch && rigs.includes(next) && <button type="button" className={s.rigPull}
        aria-label={`Pull back ${next}`} aria-expanded={selected === next}
        onClick={() => setSelected(selected === next ? '' : next)}>Pull back</button>}
    </div> : <Fragment key={id}>
    <div className={s.rigRow}>
      <strong>{id}</strong>
      {reassign && /^IC-\d+$/.test(id) && <button type="button" className={s.rigMove}
        aria-label={`Reassign rig ${id}`} aria-expanded={editing === id}
        onClick={() => { setSelected(''); setEditing(editing === id ? '' : id); }}>Reassign</button>}
      {allowReturn && (receive ? <Link className={s.rigPull} aria-label={`Pull back ${id} via Receive`}
        href={`/handover/receive?${new URLSearchParams({pullBack: booking, checkout: batch, rig: id})}`}>Pull back</Link>
        : <button className={s.rigPull} type="button" aria-label={`Pull back ${id}`} aria-expanded={selected === id}
            onClick={() => { setEditing(''); setSelected(selected === id ? '' : id); }}>Pull back</button>)}
    </div>
    {reassign && editing === id && <form data-ticket-action="replaceReservedRig" action={replaceReservedRig}
      className={s.rigConfirm} onKeyDown={event => { if (event.key === 'Escape') setEditing(''); }}>
      <input type="hidden" name="id" value={booking} />
      <input type="hidden" name="from" value={team} />
      <input type="hidden" name="previousRig" value={id} />
      <input type="hidden" name="allocationVersion" value={version} />
      <strong>Replace {id} with</strong>
      <IcNumber id="" number={index + 1} required autoFocus />
      <div className={s.prepActions}>
        <button type="button" className={s.tkGhost} onClick={() => setEditing('')}>Cancel</button>
        <button type="submit" className={s.tkBtn}>Update</button>
      </div>
    </form>}
    </Fragment>)}
    {bookedCount !== undefined && bookedCount > 1 && missing > 0 &&
      <RigCountEdit booking={booking} version={version} count={bookedCount} reserved={rigs}
        team="qc" min={Math.max(1, bookedCount - missing)} max={bookedCount - 1} />}
    {allowReturn && !receive && <form key={selected} hidden={!selected} data-ticket-action="pullBack" action={pullBack} className={s.rigConfirm}>
      <input type="hidden" name="id" value={booking} />
      <input type="hidden" name="from" value={team} />
      <input type="hidden" name={batch ? 'returnVersion' : 'allocationVersion'} value={version} />
      <RigSelection rigs={rigs} issued={!!batch} initial={selected} />
      {bookedCount !== undefined && bookedCount > 1 && <label className={s.reduceCount}>
        <input type="checkbox" name="reduceCount" value="yes" />
        Reduce the booked count by the selected rigs instead of replacing them. Keep at least one rig.
      </label>}
      {batch && <label><input type="checkbox" name="physicalReturn" value="yes" required /> I received the selected rigs from {fo} at {hub} for QC.</label>}
      <input name="reason" aria-label="Reason for pulling back" required maxLength={300} placeholder="Reason for pulling back" className={s.input} />
      <div className={s.row}>
        <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} onClick={() => setSelected('')}>Cancel</button>
        <button className={`${s.btn} ${s.danger} ${s.sm}`}>{batch ? 'Return selected rigs to QC' : 'Pull back selected rigs'}</button>
      </div>
    </form>}
  </div>;
}
