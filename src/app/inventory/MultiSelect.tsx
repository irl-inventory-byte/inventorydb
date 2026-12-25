"use client";

import { useEffect, useMemo, useState } from "react";

/**
 * A dropdown of checkboxes for a GET filter form: tick several options and
 * press Filter. Works without JavaScript (a native <details> element), and
 * each ticked box is sent as its own value, e.g. ?status=in_stock&status=with_fo.
 *
 * `searchable`: adds a type-to-filter box above the list, for long lists (e.g. everyone's name).
 * Typing narrows which options are shown; already-ticked boxes stay ticked even while hidden.
 *
 * The header's summary ("Person: 2 selected") tracks ticks live, not just the `selected` prop — the
 * checkboxes are uncontrolled (so they keep working without JS), but each one's onChange also updates
 * local state the summary reads from. That matters for a form that never reloads the page after a tick
 * (e.g. a report form with its own "Submit" button, as opposed to a GET filter bar): without this, the
 * header kept showing whatever was selected on the page's very first render, even after ticking boxes.
 */
export default function MultiSelect({
  name,
  label,
  allLabel,
  options,
  selected,
  searchable = false,
  group,
}: {
  name: string;
  label: string;
  allLabel: string;
  options: { value: string; label: string }[];
  selected: string[];
  searchable?: boolean;
  /** Give every dropdown that sits in the same filter row the same `group` string — the browser then
   *  only lets one of them be open at a time (opening one closes any other with the same name), instead
   *  of several popping open on top of each other. Omit it for a dropdown that stands alone. */
  group?: string;
}) {
  const [query, setQuery] = useState("");
  // The option list is only drawn while the dropdown is open: long lists (every person's name) drawn on
  // every filter bar made the dashboard over 1 MB. While closed, the ticked values ride along as hidden
  // inputs so the form still sends them.
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState(selected);
  // If the page re-renders with a genuinely different `selected` (e.g. after a GET filter bar reloads
  // with a new URL), pick that up instead of staying stuck on whatever was ticked before.
  const selectedKey = selected.join("\u0000");
  useEffect(() => setPicked(selected), [selectedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (value: string, checked: boolean) =>
    setPicked((prev) => (checked ? [...prev, value] : prev.filter((v) => v !== value)));

  const chosen = options.filter((o) => picked.includes(o.value));
  const summary =
    chosen.length === 0
      ? allLabel
      : chosen.length <= 2
        ? chosen.map((o) => o.label).join(", ")
        : `${chosen.length} selected`;

  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () => (q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options),
    [options, q],
  );

  return (
    <details name={group} style={{ position: "relative" }} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary
        aria-label={`${label}: ${summary}`}
        style={{
          listStyle: "none",
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          minHeight: 36,
          padding: "6px 12px",
          border: "1px solid var(--edge)",
          borderRadius: 6,
          background: chosen.length ? "var(--selected-bg)" : "var(--background)",
          color: "var(--foreground)",
          whiteSpace: "nowrap",
          maxWidth: 260,
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        <strong style={{ fontWeight: 600 }}>{label}:</strong> {summary}
        <span aria-hidden="true" style={{ fontSize: 10, marginLeft: 2 }}>
          ▼
        </span>
      </summary>

      {!open &&
        picked.map((v) => <input key={v} type="checkbox" name={name} value={v} defaultChecked hidden readOnly />)}
      {open && (
      <div
        role="group"
        aria-label={label}
        style={{
          position: "absolute",
          zIndex: 20,
          top: "calc(100% + 4px)",
          left: 0,
          minWidth: 240,
          maxHeight: 360,
          overflowY: "auto",
          padding: 8,
          background: "var(--background)",
          color: "var(--foreground)",
          border: "1px solid var(--edge)",
          borderRadius: 8,
          boxShadow: "0 6px 20px rgba(0,0,0,0.15)",
          display: "flex",
          flexDirection: "column",
          gap: 2,
        }}
      >
        {searchable && (
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search ${label.toLowerCase()}…`}
            aria-label={`Search ${label}`}
            style={{
              position: "sticky",
              top: 0,
              marginBottom: 6,
              padding: "6px 8px",
              border: "1px solid var(--edge)",
              borderRadius: 6,
              font: "inherit",
              background: "var(--background)",
              color: "var(--foreground)",
            }}
          />
        )}

        {/* Ticked options stay in the form even while a search hides them from view. */}
        {chosen
            .filter((o) => !shown.includes(o))
            .map((o) => <input key={o.value} type="checkbox" name={name} value={o.value} defaultChecked hidden readOnly />)}

        {shown.map((o) => (
          <label
            key={o.value}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              minHeight: 32,
              padding: "4px 6px",
              borderRadius: 4,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            <input
              type="checkbox"
              name={name}
              value={o.value}
              defaultChecked={picked.includes(o.value)}
              onChange={(e) => toggle(o.value, e.target.checked)}
            />
            {o.label}
          </label>
        ))}
        {shown.length === 0 && (
          <span style={{ padding: 6, color: "var(--muted-text)" }}>
            {options.length === 0 ? "Nothing to choose" : "No match"}
          </span>
        )}
      </div>
      )}
    </details>
  );
}