import t from './trip.module.css';

export function TripNoteField({back = false, value = ''}: {back?: boolean; value?: string}) {
  return <label className={t.label} style={{marginTop: 12, minWidth: 0}}>
    {back ? 'Return note' : 'Note'} (optional)
    <textarea className={t.input} name={back ? 'return_note' : 'trip_note'} rows={3} maxLength={1000}
      defaultValue={value} placeholder="Add instructions for the IFO and receiving team"
      style={{width: '100%', boxSizing: 'border-box', resize: 'vertical'}} />
  </label>;
}

export function TripNote({note}: {note?: string}) {
  return note ? <span style={{display:'block', whiteSpace:'pre-wrap', overflowWrap:'anywhere', maxWidth:'min(65ch, 70vw)', marginTop:6}}>
    <strong>Trip note:</strong> {note}
  </span> : null;
}
