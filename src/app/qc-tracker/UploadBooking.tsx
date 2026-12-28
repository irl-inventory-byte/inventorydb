"use client";

import { useBookingReview } from "./BookingReview";
import type { BookingFo } from "./booking-roster";
import { useState, useTransition } from "react";
import { splitRigs, validRigTotal, MAX_RIGS_PER_BOOKING, uploadFoCount, uploadStatus, type BookResult, type PreviewResult, type PreviewRow } from "@/lib/booking-sheet";
import s from "./tracker.module.css";
import u from "./upload.module.css";


const SAMPLE = [
  "Business name,City,Geo location,Rigs,Business start time,FO,IC,Note",
  '"Sharma Sweets, Indiranagar",Bangalore,"12.9784, 77.6408",2,10:00,,,',
  "Green Mart Whitefield,Bangalore,https://www.google.com/maps/search/?api=1&query=12.9698%2C77.7500,3,09:30 AM,,,",
  "Hotel Lakeview,Hyderabad,\"Road No. 1, Banjara Hills, Hyderabad\",1,08:00,,,",
].join("\n");

const hm = (local: string) => local.slice(11, 16);
const dayLabel = (local: string) => {
  const d = new Date(`${local.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
};
const dur = (m: number) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`;
const maxRigs = (row: PreviewRow) => MAX_RIGS_PER_BOOKING * Math.max(1, uploadFoCount(row));
const invalidRigs = (row: PreviewRow) => row.rigInput !== undefined || !validRigTotal(row.rigs, uploadFoCount(row));

type Choice = { id: string; label: string; phone?: string };

function PersonChoice({ row, options, ic = false, apply }: {
  row: PreviewRow; options: Choice[]; ic?: boolean; apply: (ids: string[]) => void;
}) {
  const role = ic ? "IC" : "FO";
  const selected = ic ? row.icNames : row.foIds;
  const original = ic ? row.sheetIc : row.sheetFo;
  const confirmed = ic ? row.icConfirmed : row.foConfirmed;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState(selected);
  const candidates = new Set(ic || confirmed ? [] : row.foOptions.flatMap(p => p.candidates ?? []));
  const [showAll, setShowAll] = useState(false);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = open ? options.filter(f => (!candidates.size || showAll || candidates.has(f.id)) && terms.every(t => `${f.label} ${f.phone ?? ""}`.toLowerCase().includes(t))) : [];
  const name = (id: string) => options.find(f => f.id === id)?.label.split(" · ")[0] ?? `Unavailable ${role}`;
  const unmatched = (ic ? row.icOptions : row.foOptions).filter(p => !p.value).map(p => p.label);
  return <>
    <div className={u.sheetName}><b>Sheet {role}:</b> {original || "Not listed"}</div>
    {!!unmatched.length && !confirmed && !ic && <div className={u.sub}>Choose the correct FO for this city before booking.</div>}
    <details className={u.pick} data-dropdown onToggle={e => {
      setOpen(e.currentTarget.open);
      if (e.currentTarget.open) { setDraft(selected); setQuery(""); setShowAll(false); }
    }}>
      <summary className={`${u.pickSummary} ${selected.length || (!confirmed && unmatched.length) ? "" : u.pickEmpty}`}>
        {!confirmed && unmatched.map(label => <span className={`${u.chip} ${ic ? u.chipIc : ""}`} key={label}>{label}</span>)}
        {!selected.length && (confirmed || !unmatched.length) && <span className={u.pickPlaceholder}>Choose {role}(s)</span>}
        {selected.map(id => <span className={`${u.chip} ${ic ? u.chipIc : ""}`} key={id}>{name(id)}</span>)}
        <span className={u.caret} aria-hidden="true">▼</span>
      </summary>
      {open && <div className={u.pickMenu}>
        {candidates.size > 0 && <button type="button" className={`${s.btn} ${s.ghost} ${s.sm}`} onClick={() => { setShowAll(!showAll); setQuery(""); }}>
          {showAll ? `Show ${candidates.size} matching FOs` : "Show all FOs in this city"}
        </button>}
        <input type="search" aria-label={`Search ${role}s for ${row.business}`} placeholder={ic ? "IC name" : "FO name, phone or email"} value={query} onChange={e => setQuery(e.target.value)} />
        <div className={u.foList}>
          {matches.map(f => <label className={u.pickOption} key={f.id}>
            <input type="checkbox" checked={draft.includes(f.id)} onChange={e => setDraft(e.target.checked ? [...draft, f.id] : draft.filter(id => id !== f.id))} />
            {f.label}
          </label>)}
          {!matches.length && <span className={s.small}>No matching {role}</span>}
        </div>
        <div className={u.foActions}>
          <button type="button" className={`${s.btn} ${s.ghost}`} onClick={() => setDraft([])}>Clear</button>
          <button type="button" className={s.btn} disabled={!draft.length} onClick={e => {
            e.currentTarget.closest("details")?.removeAttribute("open");
            apply(draft);
          }}>Apply ({draft.length})</button>
        </div>
      </div>}
    </details>
  </>;
}

/**
 * Ops "Upload sheet": upload an Excel/CSV of businesses, check the worked-out FO reporting times, pick
 * the FO(s) and Ops in-charge(s) per row, and book one business or all Ready rows. Reading and booking are server actions.
 */
export default function UploadBooking({
  fos,
  hubs,
  tomorrow,
  mapsSource,
  kit,
  preview,
  book,
}: {
  fos: BookingFo[];
  hubs: { city: string; hasSpot: boolean }[];
  tomorrow: string;
  mapsSource: "google" | "free";
  kit: { key: string; name: string; perRig: number }[];
  preview: (fd: FormData) => Promise<PreviewResult>;
  book: (fd: FormData) => Promise<BookResult>;
}) {
  const { ask, modal } = useBookingReview();
  const [day, setDay] = useState(tomorrow);
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<PreviewRow[]>([]);
  const [ics, setIcs] = useState<Choice[]>([]);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [busy, start] = useTransition();
  const [editingRigs, setEditingRigs] = useState("");
  const [filter, setFilter] = useState<"all" | ReturnType<typeof uploadStatus>>("all");
  const perRig = (key: string) => kit.find((k) => k.key === key)?.perRig ?? 0;
  const cablesPerRig = perRig("eth") + perRig("pbc") + perRig("typec");

  const read = (f: File | null, d: string) => {
    if (!f) return;
    setError("");
    setOk("");
    setFailed({});
    const fd = new FormData();
    fd.set("sheet", f);
    fd.set("day", d);
    start(async () => {
      try {
        const res = await preview(fd);
        setRows(res.rows);
        setIcs((res.availableIcs ?? []).map(name => ({ id: name, label: name })));
        setFilter("all");
        setFileName(res.fileName ?? f.name);
        if (res.error) setError(res.error);
      } catch {
        setError("Could not read the sheet. Try again.");
      }
    });
  };

  const update = (key: string, patch: Partial<PreviewRow>) => {
    setRows(rs => rs.map(r => r.key === key ? { ...r, ...patch } : r));
    setFailed(previous => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };
  const status = (r: PreviewRow) => failed[r.key] || invalidRigs(r) ? "blocked" : uploadStatus(r);
  const filters = [
    ["all", "All", u.cAll], ["ready", "Ready", u.cReady],
    ["need", "Need FO / IC", u.cNeed], ["blocked", "Can't book", u.cBad],
  ] as const;
  const visible = rows.filter(r => filter === "all" || status(r) === filter || r.key === editingRigs);
  const [bookingKey, setBookingKey] = useState("");

  // Use the same authenticated preview and route calculation for one corrected destination.
  const retryMap = (r: PreviewRow, location: string) => {
    if (!location.trim() || busy) return;
    const csv = ["Business name,City,Geo location,Rigs,Business start time",
      [r.business, r.city, location.trim(), String(r.rigs), hm(r.businessLocal)].map(v => `"${v.replaceAll('"', '""')}"`).join(",")].join("\n");
    const fd = new FormData();
    fd.set("sheet", new File([csv], "location.csv", { type: "text/csv" }));
    fd.set("day", r.businessLocal.slice(0, 10));
    start(async () => {
      try {
        const result = await preview(fd);
        const next = result.rows[0];
        if (!next?.reportLocal || next.hubId !== r.hubId) {
          update(r.key, { mapError: result.error || next?.mapError || "No route found. Check the pin and try again." });
          return;
        }
        const { roadMin, km, totalMin, reportLocal, mapPoint } = next;
        update(r.key, { roadMin, km, totalMin, reportLocal, mapPoint, location, manualTime: false,
          mapError: undefined, note: [r.note, next.note].filter(Boolean).join(" · ") });
      } catch {
        update(r.key, { mapError: "Could not check the route. Try again." });
      }
    });
  };

  const ready = rows.filter(r => status(r) === "ready");
  const submit = (row?: PreviewRow) => {
    const selected = row ? [row] : ready;
    if (busy || bookingKey || !selected.length || selected.some(r => status(r) !== "ready")) return;
    const entries = selected.flatMap(r => {
      const shares = splitRigs(r.rigs, r.foIds.length);
      return r.foIds.map((id, i) => ({
      context: `Row ${r.line} · ${r.business} · ${shares[i]} ${shares[i] === 1 ? "rig" : "rigs"}`, fo: fos.find(f => f.id === id && f.city === r.cityKey),
      }));
    });
    const fd = new FormData();
    fd.set("rows", JSON.stringify(selected));
    fd.set("mode", row ? "one" : "allReady");
    ask(fd, entries, () => {
      setBookingKey(row?.key ?? "allReady");
      setError("");
      setOk("");
      start(async () => {
        try {
          const res = await book(fd);
          const booked = new Set(res.booked);
          setRows(rs => rs.filter(r => !booked.has(r.key)));
          if (res.failed.length) {
            setFailed(previous => ({ ...previous, ...Object.fromEntries(res.failed.map(f => [f.key, f.message])) }));
            setError(row ? `${row.business} (row ${row.line}): ${res.failed[0].message}` : res.message);
          } else if (!booked.size) setError(res.message);
          else setOk(row ? `Booked ${row.business} (row ${row.line}) for ${uploadFoCount(row)} FO${uploadFoCount(row) === 1 ? "" : "s"}.` : res.message);
          if (!row || res.failed.length) setFilter("all");
        } catch {
          setError("Could not confirm the booking. Check the booking list before retrying.");
        } finally {
          setBookingKey("");
        }
      });
    }, row ? undefined : `Booking ${selected.length} Ready rows across all filters. Other rows will be skipped.`);
  };

  return (
    <div style={{ display: "grid", gap: 14 }}>
      {modal}
      <div className={u.top}>
        <div className={s.card}>
          <div className={u.step}>Step 1 · Upload</div>
          <div className={u.drop}>
            <span className={u.dropIcon} aria-hidden="true">📄</span>
            <div className={u.dropText}>
              <div className={u.dropName}>{fileName || "Choose an Excel or CSV file"}</div>
              <div className={s.small} style={{ color: "var(--secondary)" }}>{bookingKey === "allReady" ? "Booking Ready businesses…" : bookingKey ? "Booking the selected business…" : busy ? "Reading the sheet and working out road times…" : rows.length ? `${rows.length} rows read` : ".xlsx or .csv, one business per row"}</div>
            </div>
            <label className={s.field} style={{ fontWeight: 600 }}>
              Reporting date
              <input type="date" disabled={busy || !!bookingKey} value={day} onChange={(e) => { setDay(e.target.value); read(file, e.target.value); }} />
            </label>
            <label className={`${s.btn} ${s.ghost}`} style={{ cursor: "pointer" }}>
              {fileName ? "Change file" : "Choose file"}
              <input
                type="file" disabled={busy || !!bookingKey}
                accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setFile(f);
                  read(f, day);
                  e.target.value = "";
                }}
              />
            </label>
            <a className={`${s.btn} ${s.ghost}`} href={`data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE)}`} download="booking-sheet-sample.csv">⬇ Sample</a>
          </div>
          <p className={s.small} style={{ margin: 0, color: "var(--secondary)" }}>
            Sheet columns: <b>Business name</b>, <b>City</b>, <b>Geo location</b> (coordinates, a Google Maps link or an address; separate Latitude and Longitude columns also work), <b>Rigs</b>, <b>Business start time</b>. Optional: <b>FO</b>, <b>IC</b>, <b>Date</b>, <b>Note</b>.
          </p>
        </div>

        <div className={s.card}>
          <div className={`${u.step} ${u.stepGreen}`}>How reporting time is set</div>
          <div className={u.formula}>
            <span className={u.term}>Business start</span><b>−</b><span className={u.term}>Total time</span><b>=</b><span className={u.termResult}>FO reporting</span>
          </div>
          <p className={s.small} style={{ margin: 0, color: "var(--secondary)" }}>
            Total time = road time from the city hub + <b>75 min</b> (30 min items at hub + 45 min buffer).
          </p>
          <p className={s.small} style={{ margin: 0, color: "var(--secondary)" }}>
            Hub locations (from Hub Overview): {hubs.map((h) => `${h.city}${h.hasSpot ? "" : " (no location)"}`).join(" · ") || "none found"}
          </p>
          {mapsSource === "free" && <p className={s.muted} style={{ fontSize: "0.85rem" }}>Drive times come from the free OpenStreetMap service (no live traffic).</p>}
        </div>
      </div>

      {error && <p role="alert" className={s.error}>{error}</p>}
      {ok && <p role="status" className={s.ok}>{ok}</p>}

      {rows.length > 0 && (
        <div className={`${s.card} ${u.tableCard}`}>
          <div className={u.tableHead}>
            <div>
              <div className={u.step}>Step 2 · Check and book</div>
              <div className={s.small} style={{ color: "var(--secondary)", marginTop: 2 }}>FOs are matched within each city. Choose any missing or ambiguous FOs, then review names and emails before booking.</div>
            </div>
            <div className={u.counts} role="group" aria-label="Filter by booking status">
              {filters.map(([key, label, color]) => (
                <button key={key} type="button" className={`${u.count} ${color}`} aria-pressed={filter === key}
                  onClick={() => setFilter(filter === key ? "all" : key)}>
                  <b>{key === "all" ? rows.length : rows.filter(r => status(r) === key).length}</b> {label}
                </button>
              ))}
            </div>
            <button type="button" className={s.btn} disabled={!ready.length || busy || !!bookingKey} onClick={() => submit()}>
              {bookingKey === "allReady" ? "Booking…" : `Book all Ready (${ready.length})`}
            </button>
          </div>
          <div className={u.scroll} inert={!!bookingKey}>
            <table className={u.table}>
              <thead>
                <tr>
                  {["#", "Business", "Rigs", "Other items", "Business start", "Road", "Total time", "FO reporting", "FO(s)", "Ops in-charge"].map((h) => <th key={h}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {!visible.length && <tr><td colSpan={10} role="status">No rows in this filter. Select All to see every business.</td></tr>}
                {visible.map((r) => {
                  const isBad = status(r) === "blocked";
                  const why = [...r.problems, ...(failed[r.key] ? [failed[r.key]] : [])];
                  return (
                    <tr key={`${fileName}-${r.key}-${r.business}`} className={isBad ? u.bad : undefined}>
                      <td className={u.num}>{r.line}</td>
                      <td>
                        <div className={u.biz}>{r.business || "—"}</div>
                        <div className={u.sub}>{r.city}{r.hubName && r.hubName.toLowerCase() !== r.city.toLowerCase() ? ` · ${r.hubName} hub` : ""}</div>
                        {status(r) === "ready" && (
                          <button type="button" className={`${s.btn} ${u.bookOne}`} disabled={busy || !!bookingKey}
                            aria-label={`Book ${r.business}, row ${r.line}`} onClick={() => submit(r)}>
                            {bookingKey === r.key ? "Booking…" : "Book"}
                          </button>
                        )}
                        {why.map((p) => <div key={p} className={u.problem}>✕ {p}</div>)}
                        <a className={u.sub} target="_blank" rel="noopener noreferrer"
                          href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(r.mapPoint?.join(",") || [r.business, /^https?:/i.test(r.location) ? "" : r.location, r.city].filter(Boolean).join(", "))}`}>
                          {r.mapPoint ? "View pin on Maps" : "Find on Google Maps"}
                        </a>
                        {r.mapError && r.businessLocal && r.hubId && (
                          <form style={{display:"grid", gap:6, minWidth:170, maxWidth:245}} onSubmit={e => {
                            e.preventDefault(); retryMap(r, String(new FormData(e.currentTarget).get("pin") || ""));
                          }}>
                            <div role="status" className={u.sub} style={{ color: "var(--warn-text)" }}>{r.mapError}</div>
                            <input style={{minWidth:0, width:"100%", minHeight:40}} name="pin" required maxLength={4096}
                              aria-label={`Location for ${r.business}`} placeholder="Maps link or lat, long" disabled={busy} />
                            <button className={`${s.btn} ${s.ghost}`} disabled={busy}>Check route</button>
                          </form>
                        )}
                        {r.note && <div className={u.sub}>{r.note}</div>}
                      </td>
                      <td>
                        <input className={u.rigs} type="text" inputMode="numeric" aria-label={`Rigs for ${r.business}, row ${r.line}`}
                          disabled={busy || !!bookingKey} aria-invalid={invalidRigs(r)} value={r.rigInput ?? r.rigs}
                          onFocus={() => setEditingRigs(r.key)} onBlur={() => setEditingRigs("")}
                          onChange={e => {
                            const raw = e.target.value;
                            update(r.key, /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
                              ? { rigs: Number(raw), rigInput: undefined } : { rigInput: raw });
                          }} />
                        {invalidRigs(r) ? <div className={u.problem}>Enter 0–{maxRigs(r)} whole rigs.</div> :
                          uploadFoCount(r) > 1 && <div className={u.split}>{splitRigs(r.rigs, uploadFoCount(r)).join(" + ")}</div>}
                      </td>
                      <td className={u.items}>
                        {invalidRigs(r) ? "—" : <>
                        <div>🔋 Power bank <b>{perRig("pb") * r.rigs}</b> · 💾 SD <b>{perRig("sd") * r.rigs}</b></div>
                        <div>📱 Phone <b>{perRig("phone") * r.rigs}</b> · 🔌 Cables <b>{cablesPerRig * r.rigs}</b></div>
                        </>}
                      </td>
                      <td className={u.nowrap} style={{ fontWeight: 600 }}>{r.businessLocal ? hm(r.businessLocal) : "—"}</td>
                      <td className={u.nowrap}>{r.roadMin !== undefined ? <>{r.roadMin} min<div className={u.sub}>{r.km} km</div></> : "—"}</td>
                      <td className={u.nowrap} style={{ fontWeight: 600 }}>{r.totalMin !== undefined ? dur(r.totalMin) : "—"}</td>
                      <td>
                        {r.reportLocal ? (
                          <>
                            <span className={u.report}>
                              <input
                                type="time"
                                value={hm(r.reportLocal)}
                                aria-label={`FO reporting time for ${r.business}`}
                                onChange={(e) => e.target.value && update(r.key, { reportLocal: `${r.reportLocal.slice(0, 10)}T${e.target.value}` })}
                              />
                            </span>
                            <div className={u.reportDay}>{dayLabel(r.reportLocal)}</div>
                          </>
                        ) : r.manualTime && r.businessLocal ? (
                          <>
                            <span className={u.report}>
                              <input
                                type="time"
                                value=""
                                aria-label={`Type the FO reporting time for ${r.business}`}
                                onChange={(e) => e.target.value && update(r.key, { reportLocal: `${r.businessLocal.slice(0, 10)}T${e.target.value}` })}
                              />
                            </span>
                            <div className={u.reportDay}>Type the time</div>
                          </>
                        ) : (
                          <span className={u.problem}>Can&apos;t work out</span>
                        )}
                      </td>
                      <td><PersonChoice row={r} options={fos.filter(f => f.city === r.cityKey)} apply={foIds => update(r.key, { foIds, foConfirmed: true })} /></td>
                      <td><PersonChoice row={r} options={ics} ic apply={icNames => update(r.key, { icNames, icConfirmed: true })} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className={u.foot}>
            <span className={s.small}>Book saves one business. Book all Ready saves every Ready row across all filters.</span>
            <span className={u.footNote}>Items per rig: {perRig("pb")} power banks · {perRig("sd")} SD · {perRig("phone")} phone · {cablesPerRig} cables</span>
          </div>
        </div>
      )}
    </div>
  );
}
