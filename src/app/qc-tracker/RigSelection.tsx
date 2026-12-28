export default function RigSelection({ rigs, issued, initial }: { rigs: string[]; issued: boolean; initial?: string }) {
  return <fieldset style={{ flexBasis: '100%', minWidth: 0, border: 0, padding: 0, margin: 0 }}>
    <legend>Choose rigs to pull back</legend>
    {rigs.map(id => <label key={id} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44 }}>
      <input type="checkbox" name="returnRig" value={id} defaultChecked={initial ? initial === id : rigs.length === 1} />
      <strong>{id}</strong>
    </label>)}
    {rigs.length > 1 && <small>Choose one or more. Unchecked rigs {issued ? 'stay with the FO' : 'stay reserved'}.</small>}
  </fieldset>;
}
