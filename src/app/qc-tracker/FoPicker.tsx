"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

type Fo = { id: string; label: string; phone?: string; email?: string };

function displayName(fo: Fo) {
  return fo.email === undefined ? fo.label : fo.label.split(" — ")[0];
}

function contact(fo: Fo) {
  return <span style={{ display: "grid", gap: 3, marginTop: 4, fontWeight: 400, overflowWrap: "anywhere" }}>
    <span>Email: {fo.email || "Not provided"}</span>
    <span>Mobile: {fo.phone?.trim() || "Not provided"}</span>
  </span>;
}

/**
 * FO picker for a booking: type part of a name or phone number to narrow the list, then pick one.
 * The chosen person_id is sent as a hidden "fo" field; typed text must always match a selection.
 */
export default function FoPicker({ fos, initial, name = "fo", required = true, onPick, onClear }: {
  fos: Fo[]; initial?: string; name?: string; required?: boolean; onPick?: () => void; onClear?: () => void;
}) {
  const listId = useId();
  const start = initial ? fos.find((f) => f.id === initial) : undefined;
  const [chosen, setChosen] = useState<Fo | undefined>(start);
  const [text, setText] = useState(start?.label ?? "");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (chosen && !fos.some(f => f.id === chosen.id && f.label === chosen.label)) {
      setChosen(undefined);
      setText("");
      input.current?.setCustomValidity("");
      onClear?.();
    }
  }, [chosen, fos, onClear]);

  const matches = useMemo(() => {
    if (!open) return [];
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const all = chosen && text === chosen.label ? fos : fos.filter((f) => words.every((w) => `${f.label} ${f.phone ?? ""}`.toLowerCase().includes(w)));
    return all;
  }, [fos, text, chosen, open]);

  const pick = (f: Fo) => {
    setChosen(f);
    setText(f.label);
    setOpen(false);
    input.current?.setCustomValidity("");
    onPick?.();
  };

  return (
    <div style={{ position: "relative", minWidth: 0 }}>
      <input type="hidden" name={name} value={chosen?.id ?? ""} />
      <input
        ref={input}
        type="text"
        required={required}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={onClear ? "Search name, phone or email" : "Type FO name or phone"}
        title={chosen?.label}
        value={chosen ? displayName(chosen) : text}
        onChange={(e) => {
          setText(e.target.value);
          setChosen(undefined);
          setOpen(true);
          setActive(0);
          e.target.setCustomValidity(e.target.value ? "Pick the FO from the list." : "");
        }}
        onFocus={(e) => {
          setOpen(true);
          e.target.select();
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, matches.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter" && open && matches[active]) {
            e.preventDefault();
            pick(matches[active]);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
        style={{ width: "100%" }}
      />
      {open && (
        <ul
          id={listId}
          role="listbox"
          style={{
            position: "absolute",
            zIndex: 20,
            left: 0,
            right: 0,
            top: "100%",
            margin: "2px 0 0",
            padding: 4,
            listStyle: "none",
            maxHeight: 280,
            overflowY: "auto",
            background: "var(--background)",
            border: "1px solid var(--edge)",
            borderRadius: 8,
            boxShadow: "0 8px 24px rgba(15,23,42,0.12)",
          }}
        >
          {matches.length === 0 ? (
            <li style={{ padding: "8px 10px", color: "var(--muted-text)" }}>No FO matches. Add them in Manage people.</li>
          ) : (
            matches.map((f, i) => (
              <li
                key={f.id}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(f);
                }}
                onMouseEnter={() => setActive(i)}
                style={{
                  overflowWrap: "anywhere",
                  padding: "8px 10px",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: i === active ? "var(--btn-bg)" : chosen?.id === f.id ? "var(--soft-bg)" : "transparent",
                  color: i === active ? "var(--btn-text)" : "var(--foreground)",
                }}
              >
                {displayName(f)}
                {f.email !== undefined && contact(f)}
              </li>
            ))
          )}
        </ul>
      )}
      {!open && chosen && chosen.email !== undefined && contact(chosen)}
    </div>
  );
}
