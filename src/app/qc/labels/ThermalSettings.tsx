import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { printLayout, thermalSetup } from "./print";

const storageKey = "qc.thermal-roll.v1";
const rotations = ["0", "90", "180", "270"];
const fields = [
  ["w", "Width", 20, 100, 0.1], ["h", "Height", 20, 100, 0.1],
  ["gap", "Gap", 0, 10, 0.1], ["scale", "Scale", 60, 110, 1],
  ["left", "Horizontal", -5, 5, 0.1], ["top", "Vertical", -5, 5, 0.1],
] as const;
type Field = typeof fields[number][0];
type Settings = Record<Field, number> & { feed: string; raised: boolean };

function restore(raw: string): Settings {
  const data = JSON.parse(raw);
  if (!data || !rotations.includes(data.feed)) throw Error("Invalid rotation");
  // Preserve an existing manual vertical correction on older stations.
  const settings: Settings = { ...thermalSetup, feed: data.feed,
    raised: typeof data.raised === "boolean" ? data.raised : data.top === 0 };
  for (const [key, , min, max, step] of fields) {
    const n = data[key];
    if (!Number.isFinite(n) || n < min || n > max || Math.abs(n / step - Math.round(n / step)) > 1e-6)
      throw Error("Invalid print setting");
    settings[key] = n;
  }
  return settings;
}

function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  return () => window.removeEventListener("storage", update);
}
function readSettings() {
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return "";
  }
}

export function useThermalSettings(notify: (message: string) => void) {
  const raw = useSyncExternalStore(subscribe, readSettings, () => null);
  const stored = useMemo(() => {
    if (raw === null) return thermalSetup;
    try { return restore(raw); } catch { return null; }
  }, [raw]);
  const [temporary, setTemporary] = useState<Settings | null>(null);
  const saved = temporary ?? stored ?? thermalSetup;
  const [draft, setDraft] = useState<Settings | null>(null);
  useEffect(() => {
    if (!stored && !temporary) notify("Could not load thermal settings. Using the default roll.");
  }, [notify, stored, temporary]);
  const current = draft ?? saved;
  const setup = { ...thermalSetup, ...current, raised: current.raised && current.top >= 0 };
  function save() {
    if (!draft) return;
    setDraft(null);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(draft));
      setTemporary(null);
      notify("Thermal settings saved in this browser.");
    } catch {
      setTemporary(draft);
      notify("Settings applied for this page only. Browser storage is unavailable.");
    }
  }
  return { setup, saved, draft, setDraft, save };
}

export function ThermalSettings({ setup, saved, draft, setDraft, save }: ReturnType<typeof useThermalSettings>) {
  const [typing, setTyping] = useState<Partial<Record<Field, string>>>({});
  const { width, height } = printLayout(setup);
  const standard = setup.w === 50 && setup.h === 25 && setup.feed === "0";
  function moveTo(left: number) {
    if (!draft) return;
    setTyping({ ...typing, left: undefined });
    setDraft({ ...draft, left: Math.round(left * 10) / 10 });
  }
  return <>
    <div className="qh-stock">
      <div><b>{width} × {height} mm</b>
        <span>{setup.gap} mm gap · Black &amp; white
          {standard && setup.raised && " · Raised"}
          {setup.left !== 0 && ` · ${Math.abs(setup.left)} mm ${setup.left < 0 ? "left" : "right"}`}</span></div>
      <button className="qh-btn" type="button" aria-expanded={!!draft} aria-label={draft ? "Cancel thermal edits" : "Edit thermal settings"}
        onClick={() => { setTyping({}); setDraft(draft ? null : saved); }}>
        {!draft && <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M4 15 16 3a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L9 20l-6 1zM14 5l5 5" />
        </svg>}{draft ? "Cancel" : "Edit"}
      </button>
    </div>
    {draft && <form className="qh-calibrate" aria-label="Thermal print settings" onSubmit={e => { e.preventDefault(); save(); }}>
      {standard && <div className="qh-seg dark" role="group" aria-label="Label position">
        {[true, false].map(raised => <button type="button" key={String(raised)}
          aria-pressed={setup.raised === raised} onClick={() => {
            setTyping({ ...typing, top: undefined });
            setDraft({ ...draft, raised, top: 0 });
          }}>{raised ? "Raised" : "Centred"}</button>)}
      </div>}
      <div className="qh-calibration-grid">
        {fields.map(([key, label, min, max, step]) => <label key={key}>
          {label} ({key === "scale" ? "%" : "mm"})
          <input name={key} type="number" required min={min} max={max} step={step}
            value={typing[key] ?? draft[key]} onChange={e => {
              setTyping({ ...typing, [key]: e.target.value });
              if (e.target.validity.valid) setDraft({ ...draft, [key]: e.target.valueAsNumber });
            }} />
          <small>Enter {min} to {max} in steps of {step}.</small>
        </label>)}
      </div>
      <div className="qh-align" role="group" aria-label="Horizontal print alignment">
        <button className="qh-btn" type="button" disabled={draft.left < -4} onClick={() => moveTo(draft.left - 1)}>← Left 1 mm</button>
        <button className="qh-btn" type="button" onClick={() => moveTo(0)}>Centre</button>
        <button className="qh-btn" type="button" disabled={draft.left > 4} onClick={() => moveTo(draft.left + 1)}>Right 1 mm →</button>
      </div>
      {standard && <p>Raised leaves more room below the time. Centred restores the regular layout. Selecting either resets the vertical offset.</p>}
      <p>Printing too far right? Move left, then test one sticker. Negative vertical values move the centred layout up.</p>
      <label>Print rotation
        <select value={draft.feed} onChange={e => setDraft({ ...draft, feed: e.target.value })}>
          {rotations.map(angle => <option key={angle} value={angle}>{angle}°</option>)}
        </select>
      </label>
      <p>Set printer paper to <strong>{width} × {height} mm</strong> after rotation. Set the {setup.gap} mm gap separately on the printer.</p>
      <div className="qh-calibrate-actions">
        <button className="qh-btn" type="button" onClick={() => { setTyping({}); setDraft(thermalSetup); }}>Reset defaults</button>
        <button className="qh-primary" type="submit">Save settings</button>
      </div>
    </form>}
  </>;
}
