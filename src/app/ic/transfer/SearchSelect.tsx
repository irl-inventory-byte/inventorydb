"use client";

import { useId, useMemo, useRef, useState } from "react";

export interface SearchOption {
  id: string;
  name: string;
}

/**
 * A dropdown you can type into: typing narrows the list by name, click (or arrow keys + Enter) picks one.
 * The chosen id goes in a hidden input called `name`, so it works inside a normal form.
 */
export default function SearchSelect({
  name,
  options,
  value,
  onChange,
  placeholder,
  disabled,
  required,
  ariaLabel,
}: {
  name: string;
  options: SearchOption[];
  value: string;
  onChange: (id: string) => void;
  placeholder: string;
  disabled?: boolean;
  required?: boolean;
  ariaLabel: string;
}) {
  const chosen = options.find((o) => o.id === value);
  const [text, setText] = useState<string | null>(null); // null: not typing, show the chosen name
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const query = (text ?? "").trim().toLowerCase();
  const matches = useMemo(
    () => (query ? options.filter((o) => o.name.toLowerCase().includes(query)) : options),
    [options, query],
  );

  const pick = (o: SearchOption) => {
    setText(null);
    setOpen(false);
    onChange(o.id);
    inputRef.current?.blur();
  };

  return (
    <div style={{ position: "relative", width: "100%", maxWidth: 480 }}>
      <input type="hidden" name={name} value={value} />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        autoComplete="off"
        disabled={disabled}
        // Holds the chosen name, so the browser's own "required" check works on a picked value only.
        required={required}
        placeholder={placeholder}
        value={text ?? chosen?.name ?? ""}
        onFocus={(e) => {
          setOpen(true);
          setActive(0);
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setActive(0);
          if (value) onChange("");
        }}
        onBlur={() => {
          // Let a click on an option land first.
          setTimeout(() => {
            setOpen(false);
            setText(null);
          }, 150);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, matches.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter") {
            if (open && matches[active]) {
              e.preventDefault();
              pick(matches[active]);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
            setText(null);
          }
        }}
        style={{
          width: "100%",
          padding: "8px 10px",
          border: "1px solid var(--edge)",
          borderRadius: 6,
          font: "inherit",
          background: disabled ? "var(--soft-bg)" : undefined,
        }}
      />
      {open && !disabled && (
        <ul
          id={listId}
          role="listbox"
          style={{
            position: "absolute",
            zIndex: 50,
            top: "100%",
            left: 0,
            right: 0,
            margin: "4px 0 0",
            padding: 0,
            listStyle: "none",
            maxHeight: 260,
            overflowY: "auto",
            background: "var(--background, #fff)",
            color: "var(--foreground, #111)",
            border: "1px solid var(--edge)",
            borderRadius: 6,
            boxShadow: "0 6px 18px rgba(0,0,0,0.15)",
          }}
        >
          {matches.length === 0 ? (
            <li style={{ padding: "8px 10px", color: "var(--muted-text)" }}>No match</li>
          ) : (
            matches.map((o, i) => (
              <li
                key={o.id}
                role="option"
                aria-selected={o.id === value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o);
                }}
                onMouseEnter={() => setActive(i)}
                style={{
                  padding: "8px 10px",
                  cursor: "pointer",
                  background: i === active ? "var(--selected-bg)" : undefined,
                  fontWeight: o.id === value ? 600 : undefined,
                }}
              >
                {o.name}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
