"use client";

import { useRef, useState, type CSSProperties } from "react";
import type { SdCardDuration } from "@/lib/schema";
import { displayHms } from "@/lib/duration";
import { formatIst } from "@/lib/time";
import { lookupImEntryForRig } from "./actions";

const IC_NAMES = [
  "Aditya", "Anshitha", "Bhavana", "Hari Prasad M S", "Hemanth", "Kavya", "Kusuma H",
  "MALIAKA", "Mohit", "NAVEEN", "Niharika", "Prajakta", "Priyanshu", "Sohan", "Spoorthi",
  "Sumit", "Tejash", "Yashaswini", "Ritika", "Sujay", "Arush", "Nishanth", "Devesh",
  "Krishen", "Abhijnan", "Kshithi", "Shashwath", "Suhaib", "Kavin", "Smita", "Brunda",
  "vinay", "Nandadeep", "Nikshitha", "Nancy", "Franklin", "Akshay", "Guru",
];

// The "recent entries" filter bar (date range + city, plus member/FO-IFO/IC): both im/page.tsx and
// rig/page.tsx already compute these from the URL and filter `recent` server-side before it ever
// reaches this component — this just renders the GET form that sets them.
type Filters = { from: string; to: string; member: string; foIfo: string; city: string; ic: string };

export default function SdDetailsForm({
  team, action, memberLabel, memberOptions, foIfoOptions, cities, saved, error, recent, defaultMember, filters,
}: {
  team: "im" | "rig";
  action: (formData: FormData) => void;
  memberLabel: string;
  memberOptions: { id: string; name: string }[];
  foIfoOptions: { id: string; name: string }[];
  cities: [string, { id: string; name: string }[]][];
  saved: boolean;
  error: string;
  recent: SdCardDuration[];
  defaultMember?: string;
  filters: Filters;
}) {
  // These six are copied forward from the most recent prior entry for the same serial (see
  // lookupSdDetailsBySerial in ./actions) once the serial field loses focus — kept as controlled state
  // so the lookup can fill them in. Everything else on the form stays uncontrolled/native.
  const [foIfo, setFoIfo] = useState("");
  const [icName, setIcName] = useState("");
  const [icNumber, setIcNumber] = useState("");
  const [city, setCity] = useState("");
  const [duration, setDuration] = useState("0:00:00");
  const [rawClips, setRawClips] = useState("");
  const [detected, setDetected] = useState("");
  const [autofillStatus, setAutofillStatus] = useState<"" | "looking" | "filled" | "none">("");
  // Serial and SD card date both need to be filled in before the lookup can run — see their onBlur
  // handlers below, either of which can trigger it once the other is already filled.
  const serialRef = useRef<HTMLInputElement>(null);
  const cardDateRef = useRef<HTMLInputElement>(null);

  async function runLookup() {
    // IM form: nothing is pre-filled from a prior entry anymore — every field is typed fresh. The
    // Rig (Productivity team) form keeps the auto-fill below, now matched against the IM entry for
    // this exact serial + SD card date only — no other data is fetched.
    if (team === "im") return;
    const serial = serialRef.current?.value.trim() ?? "";
    const cardDate = cardDateRef.current?.value.trim() ?? "";
    if (!serial || !cardDate) return;
    setAutofillStatus("looking");
    try {
      const match = await lookupImEntryForRig(serial, cardDate);
      if (!match) {
        setAutofillStatus("none");
        return;
      }
      if (match.fo_ifo) setFoIfo(match.fo_ifo);
      if (match.ic_name) setIcName(match.ic_name);
      if (match.ic_number) setIcNumber(match.ic_number);
      if (match.city) setCity(match.city);
      if (match.duration) setDuration(match.duration);
      if (match.raw_clips) setRawClips(match.raw_clips);
      setAutofillStatus("filled");
    } catch {
      setAutofillStatus("none");
    }
  }

  const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, fontSize: "0.82rem", color: "var(--secondary)" };
  const input: CSSProperties = { fontSize: "0.9rem", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--edge)" };

  return (
    <>
      {error && (
        <p style={{ background: "var(--error-bg)", border: "1px solid var(--rule)", color: "var(--error-text)", padding: "8px 12px", borderRadius: 6, fontSize: "0.85rem" }}>
          {error}
        </p>
      )}
      {saved && (
        <p style={{ background: "var(--ok-bg)", border: "1px solid var(--rule)", color: "var(--ok-text)", padding: "8px 12px", borderRadius: 6, fontSize: "0.85rem" }}>
          Saved.
        </p>
      )}

      <form
        action={action}
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10, alignItems: "end", marginBottom: 20 }}
      >
        <input type="hidden" name="team" value={team} />
        <label style={field}>
          SD card date *
          <input
            type="date"
            name="card_date"
            required
            max={new Date().toISOString().slice(0, 10)}
            style={input}
            ref={cardDateRef}
            onBlur={() => {
              // Whichever of serial/date is filled in second triggers the lookup — so it fires
              // whether the card is scanned first or the date is picked first.
              runLookup();
            }}
          />
        </label>
        <label style={field}>
          {memberLabel} *
          <input
            list="member-options"
            name="team_member"
            required
            defaultValue={defaultMember || ""}
            placeholder={`Select or type ${memberLabel}`}
            autoComplete="off"
            style={input}
          />
          <datalist id="member-options">
            {memberOptions.map((m) => (
              <option key={m.id} value={m.name} />
            ))}
          </datalist>
        </label>
        <label style={field}>
          SD card serial number / asset tag *
          <input
            type="text"
            name="serial"
            required
            placeholder="Serial or asset tag"
            style={input}
            ref={serialRef}
            onBlur={() => runLookup()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runLookup();
              }
            }}
          />
          {autofillStatus === "looking" && <span style={{ fontSize: "0.72rem", color: "var(--muted-text)" }}>Looking up this card…</span>}
          {autofillStatus === "filled" && (
            <span style={{ fontSize: "0.72rem", color: "var(--ok-text)" }}>Filled in from IM&apos;s entry for this card and date — check before submitting.</span>
          )}
          {autofillStatus === "none" && (
            <span style={{ fontSize: "0.72rem", color: "var(--muted-text)" }}>No IM entry found for this card on this date.</span>
          )}
        </label>
        {team === "im" && (
          <label style={field}>
            Detected *
            <select name="detected" required style={input} value={detected} onChange={(e) => setDetected(e.target.value)}>
              <option value="" disabled>
                Detected or Not detected
              </option>
              <option value="detected">Detected</option>
              <option value="not_detected">Not detected</option>
            </select>
          </label>
        )}
        <label style={field}>
          FO / IFO *
          <input
            list="foifo-options"
            name="fo_ifo"
            required
            placeholder="Select or type FO / IFO"
            autoComplete="off"
            style={input}
            value={foIfo}
            onChange={(e) => setFoIfo(e.target.value)}
          />
          <datalist id="foifo-options">
            {foIfoOptions.map((p) => (
              <option key={p.id} value={p.name} />
            ))}
          </datalist>
        </label>
        <label style={field}>
          IC name *
          <input
            list="ic-name-options"
            name="ic_name"
            required
            placeholder="Select or type IC name"
            autoComplete="off"
            style={input}
            value={icName}
            onChange={(e) => setIcName(e.target.value)}
          />
          <datalist id="ic-name-options">
            {IC_NAMES.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label style={field}>
          City *
          <select name="city" required style={input} value={city} onChange={(e) => setCity(e.target.value)}>
            <option value="" disabled>
              Select city
            </option>
            {cities.map(([c]) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label style={field}>
          IC-Number (must start with IC-) *
          <input
            type="text"
            name="ic_number"
            required
            pattern="IC-.*"
            title="Must start with IC-"
            placeholder="IC-123"
            style={input}
            value={icNumber}
            onChange={(e) => setIcNumber(e.target.value)}
          />
        </label>
        <label style={field}>
          Duration (HH:MM:SS) *
          <input
            type="text"
            name="duration"
            required
            pattern="\d{1,2}:\d{2}:\d{2}"
            placeholder="HH:MM:SS (e.g. 01:30:45)"
            style={input}
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
          />
        </label>
        {team === "rig" && (
          <label style={field}>
            Failed hours (HH:MM:SS)
            <input
              type="text"
              name="failed_hours"
              pattern="\d{1,2}:\d{2}:\d{2}"
              placeholder="HH:MM:SS, leave blank if none"
              style={input}
              defaultValue="0:00:00"
            />
          </label>
        )}
        {team === "rig" && (
          <label style={field}>
            Failed clips
            <input type="number" name="failed_raw_clips" min={0} placeholder="e.g. 2, leave blank if none" style={input} />
          </label>
        )}
        {team === "rig" && (
          <label style={field}>
            Note
            <input type="text" name="note" placeholder="Optional note, leave blank if none" style={input} />
          </label>
        )}
        <label style={field}>
          No. of raw clips *
          <input
            type="number"
            name="raw_clips"
            required
            min={0}
            placeholder="e.g. 25"
            style={input}
            value={rawClips}
            onChange={(e) => setRawClips(e.target.value)}
          />
        </label>
        <div style={{ display: "flex", alignItems: "flex-end" }}>
          <button
            type="submit"
            style={{ fontSize: "0.9rem", padding: "9px 18px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--btn-bg)", color: "var(--btn-text)", cursor: "pointer" }}
          >
            Submit
          </button>
        </div>
      </form>

      <form
        method="get"
        style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", margin: "0 0 12px", fontSize: "0.85rem", color: "var(--secondary)" }}
      >
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          From <input type="date" name="from" defaultValue={filters.from} style={input} />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          To <input type="date" name="to" defaultValue={filters.to} style={input} />
        </label>
        <select name="city" defaultValue={filters.city} style={input} aria-label="City">
          <option value="">All cities</option>
          {cities.map(([c]) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <button
          type="submit"
          style={{ fontSize: "0.85rem", padding: "7px 14px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--btn-bg)", color: "var(--btn-text)", cursor: "pointer" }}
        >
          Filter
        </button>
        {(filters.from || filters.to || filters.city || filters.member || filters.foIfo || filters.ic) && (
          <a href={`/sd-details/${team}`} style={{ fontSize: "0.85rem", color: "var(--foreground)" }}>
            Clear filters
          </a>
        )}
      </form>

      {recent.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.82rem" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "2px solid var(--rule)" }}>
                <th style={{ padding: "6px 8px" }}>Date</th>
                {team === "rig" && <th style={{ padding: "6px 8px" }}>Team</th>}
                <th style={{ padding: "6px 8px" }}>{memberLabel}</th>
                <th style={{ padding: "6px 8px" }}>FO / IFO</th>
                <th style={{ padding: "6px 8px" }}>IC</th>
                <th style={{ padding: "6px 8px" }}>City</th>
                <th style={{ padding: "6px 8px" }}>Serial</th>
                <th style={{ padding: "6px 8px" }}>Duration</th>
                {team === "rig" && <th style={{ padding: "6px 8px" }}>Failed</th>}
                {team === "rig" && <th style={{ padding: "6px 8px" }}>Failed clips</th>}
                <th style={{ padding: "6px 8px" }}>Clips</th>
                {team === "im" && <th style={{ padding: "6px 8px" }}>Detected</th>}
                {team === "rig" && <th style={{ padding: "6px 8px" }}>Note</th>}
                <th style={{ padding: "6px 8px" }}>Submitted</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((r) => (
                <tr key={r.record_id} style={{ borderBottom: "1px solid var(--rule)" }}>
                  <td style={{ padding: "6px 8px" }}>{r.card_date}</td>
                  {team === "rig" && <td style={{ padding: "6px 8px" }}>Productivity team</td>}
                  <td style={{ padding: "6px 8px" }}>{r.team_member}</td>
                  <td style={{ padding: "6px 8px" }}>{r.fo_ifo || "—"}</td>
                  <td style={{ padding: "6px 8px" }}>
                    {r.ic_name} {r.ic_number && `(${r.ic_number})`}
                  </td>
                  <td style={{ padding: "6px 8px" }}>{r.city}</td>
                  <td style={{ padding: "6px 8px" }}>{r.serial}</td>
                  <td style={{ padding: "6px 8px" }}>{displayHms(r.duration)}</td>
                  {team === "rig" && <td style={{ padding: "6px 8px" }}>{displayHms(r.failed_hours)}</td>}
                  {team === "rig" && <td style={{ padding: "6px 8px" }}>{r.failed_raw_clips || "—"}</td>}
                  <td style={{ padding: "6px 8px" }}>{r.raw_clips}</td>
                  {team === "im" && (
                    <td style={{ padding: "6px 8px" }}>{r.detected === "detected" ? "Detected" : r.detected === "not_detected" ? "Not detected" : "—"}</td>
                  )}
                  {team === "rig" && <td style={{ padding: "6px 8px" }}>{r.note || "—"}</td>}
                  <td style={{ padding: "6px 8px", color: "var(--muted-text)" }}>{r.recorded_at ? formatIst(r.recorded_at) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}