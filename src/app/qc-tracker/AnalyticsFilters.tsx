"use client";

import { useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import FilterForm from "../FilterForm";
import { periods, type Preset, validAnalyticsFilters } from "./analytics-period";
import type { AnalyticsFilter } from "./analytics-data";
import s from "./tracker.module.css";
import a from "./ticket-summary.module.css";

export default function AnalyticsFilters({
  filters,
  today,
  team,
  opsNames,
  hubs,
  children,
}: {
  filters: AnalyticsFilter & { period: Preset };
  today: string;
  team: string;
  opsNames: string[];
  hubs: { hub_id: string; name: string }[];
  children: ReactNode;
}) {
  const [draft, setDraft] = useState(filters);
  const [error, setError] = useState("");
  const fromRef = useRef<HTMLInputElement>(null);
  const edit = (patch: Partial<typeof filters>) => {
    setError("");
    setDraft((d) => ({ ...d, ...patch }));
  };
  const pending = (Object.keys(filters) as (keyof typeof filters)[]).some((k) => draft[k] !== filters[k]);
  return (
    <FilterForm
      className={`${s.card} ${s.analyticsFilters} ${a.root}`}
      aria-label="Analytics filters"
      onSubmit={(e) => {
        if (!validAnalyticsFilters(draft)) {
          e.preventDefault();
          setError(
            draft.from > draft.to
              ? "From date must be on or before To date."
              : "Check the reporting dates and filters.",
          );
        }
      }}
    >
      <input type="hidden" name="view" value="analytics" />
      <input type="hidden" name="period" value={draft.period} />
      {team && <input type="hidden" name="team" value={team} />}
      <div className={a.periods} role="group" aria-label="Period, India time">
        {periods(today).map((p) => (
          <button
            key={p.key}
            type="button"
            aria-pressed={draft.period === p.key}
            onClick={(e) => {
              // Next Form reads the inputs synchronously when requestSubmit fires.
              flushSync(() => edit({ period: p.key, from: p.from, to: today }));
              e.currentTarget.form?.requestSubmit();
            }}
          >
            {p.label}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={draft.period === "custom"}
          onClick={() => {
            edit({ period: "custom" });
            fromRef.current?.focus();
          }}
        >
          Custom
        </button>
        <span>Dates in IST</span>
      </div>
      {(["from", "to"] as const).map((key) => (
        <label key={key} className={s.field}>
          {key === "from" ? "From date" : "To date"}
          <input
            ref={key === "from" ? fromRef : undefined}
            type="date"
            required
            name={key}
            min="1900-01-01"
            max="2100-12-31"
            value={draft[key]}
            aria-invalid={!!error}
            aria-describedby={error ? "analytics-error" : undefined}
            className={s.input}
            onChange={(e) => edit({ [key]: e.target.value, period: "custom" })}
          />
        </label>
      ))}
      <label className={`${s.field} ${s.analyticsSearch}`}>
        FO name or phone
        <input
          name="fo"
          maxLength={256}
          placeholder="Search FO"
          value={draft.fo}
          className={s.input}
          onChange={(e) => edit({ fo: e.target.value })}
        />
      </label>
      <label className={s.field}>
        Ops in-charge
        <select name="ops" value={draft.ops} className={s.input} onChange={(e) => edit({ ops: e.target.value })}>
          <option value="">All Ops</option>
          {opsNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label className={s.field}>
        Location
        <select name="hub" value={draft.hub} className={s.input} onChange={(e) => edit({ hub: e.target.value })}>
          <option value="">All locations</option>
          {hubs.map((h) => (
            <option key={h.hub_id} value={h.hub_id}>
              {h.name}
            </option>
          ))}
        </select>
      </label>
      <div className={s.analyticsActions}>
        <button type="submit" className={`${s.btn} ${pending ? a.pending : ""}`}>
          Show
        </button>
        <Link
          href="/qc-tracker?view=analytics"
          className={`${s.btn} ${s.ghost}`}
          onClick={() => edit({ period: "today", from: today, to: today, fo: "", ops: "", hub: "" })}
        >
          Reset
        </Link>
        {children}
      </div>
      {(error || pending) && (
        <p id="analytics-error" role={error ? "alert" : "status"} className={`${a.note} ${error ? a.bad : ""}`}>
          {error || "Filters changed. Press Show to update the numbers and Excel download."}
        </p>
      )}
    </FilterForm>
  );
}
