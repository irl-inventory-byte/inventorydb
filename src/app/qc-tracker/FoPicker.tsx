"use client";

import { useId, useMemo, useRef, useState } from "react";

type Fo = { id: string; label: string };

/**
 * FO picker for a booking: type part of a name or phone number to narrow the list, then pick one.
 * The chosen person_id is sent as a hidden "fo" field; the form can't be sent until an FO is picked.
 */
export default function FoPicker({ fos, initial, name = "fo" }: { fos: Fo[]; initial?: string; name?: string }) {
  const listId = useId();
  const start = fos.find((f) => f.id === initial);
  const [chosen, setChosen] = useState<Fo | undefined>(start);
  const [text, setText] = useState(start?.label ?? "");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const all = chosen && text === chosen.label ? fos : fos.filter((f) => words.every((w) => f.label.toLowerCase().includes(w)));
    return all.slice(0, 60);
  }, [fos, text, chosen]);

  const pick = (f: Fo) => {
    setChosen(f);
    setText(f.label);
    setOpen(false);
    input.current?.setCustomValidity("");
  };

  return (
    <div style={{ position: "relative" }}>
      <input type="hidden" name={name} value={chosen?.id ?? ""} />
      <input
        ref={input}
        type="text"
        required
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder="Type FO name or phone"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setChosen(undefined);
          setOpen(true);
          setActive(0);
          e.target.setCustomValidity("Pick the FO from the list.");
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
        onInvalid={(e) => {
          if (!chosen) e.currentTarget.setCustomValidity("Pick the FO from the list.");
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
                  padding: "8px 10px",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: i === active ? "var(--btn-bg)" : chosen?.id === f.id ? "var(--soft-bg)" : "transparent",
                  color: i === active ? "var(--btn-text)" : "var(--foreground)",
                }}
              >
                {f.label}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
