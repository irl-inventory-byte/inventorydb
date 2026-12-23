"use client";

import { useMemo, useState, useTransition } from "react";
import type { BookResult, PreviewResult, PreviewRow } from "@/lib/booking-sheet";
import s from "./tracker.module.css";
import u from "./upload.module.css";

type Option = { value: string; label: string };

const SAMPLE = [
  "Business name,City,Geo location,Rigs,Business start time,FO,IC,Note",
  '"Sharma Sweets, Indiranagar",Bangalore,"12.9784, 77.6408",2,10:00,,,',
  "Green Mart Whitefield,Bangalore,https://maps.app.goo.gl/xxxxxxxx,3,09:30 AM,,,",
  "Hotel Lakeview,Hyderabad,\"Road No. 1, Banjara Hills, Hyderabad\",1,08:00,,,",
].join("\n");

const hm = (local: string) => local.slice(11, 16);
const dayLabel = (local: string) => {
  const d = new Date(`${local.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
};
const dur = (m: number) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`;
const share = (rigs: number, n: number) => Array.from({ length: n }, (_, i) => Math.floor(rigs / n) + (i < rigs % n ? 1 : 0));

/** Multi-pick dropdown with a search box (several FOs, or several Ops in-charges, per row). */
function Pick({ options, value, onChange, empty, ic }: { options: Option[]; value: string[]; onChange: (v: string[]) => void; empty: string; ic?: boolean }) {
  const [q, setQ] = useState("");
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (words.length ? options.filter((o) => words.every((w) => o.label.toLowerCase().includes(w))) : options).slice(0, 80);
  const label = (v: string) => options.find((o) => o.value === v)?.label.split(" · ")[0] ?? v;
  return (
    <details className={u.pick} data-dropdown>
      <summary className={`${u.pickSummary} ${value.length ? "" : u.pickEmpty}`}>
        {value.length === 0 && <span className={u.pickPlaceholder}>{empty}</span>}
        {value.map((v) => (
          <span key={v} className={`${u.chip} ${ic ? u.chipIc : ""}`}>{label(v)}</span>
        ))}
        <span className={u.caret} aria-hidden="true">▼</span>
      </summary>
      <div className={u.pickMenu}>
        <input type="search" placeholder="Type a name or phone" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        {shown.map((o) => (
          <label key={o.value} className={u.pickOption}>
            <input
              type="checkbox"
              checked={value.includes(o.value)}
              onChange={(e) => onChange(e.target.checked ? [...value, o.value] : value.filter((v) => v !== o.value))}
            />
            {o.label}
          </label>
        ))}
        {!shown.length && <span className={s.small}>No match.</span>}
      </div>
    </details>
  );
}

/**
 * Ops "Upload sheet": upload an Excel/CSV of businesses, check the worked-out FO reporting times, pick
 * the FO(s) and Ops in-charge(s) per row, and book them all. Reading and booking are server actions.
 */
export default function UploadBooking({
  fos,
  ics,
  hubs,
  tomorrow,
  mapsSource,
  kit,
  preview,
  book,
}: {
  fos: Option[];
  ics: string[];
  hubs: { city: string; hasSpot: boolean }[];
  tomorrow: string;
  mapsSource: "google" | "free";
  kit: { key: string; name: string; perRig: number }[];
  preview: (fd: FormData) => Promise<PreviewResult>;
  book: (fd: FormData) => Promise<BookResult>;
}) {
  const [day, setDay] = useState(tomorrow);
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<PreviewRow[]>([]);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [busy, start] = useTransition();
  const icOptions = useMemo(() => ics.map((n) => ({ value: n, label: n })), [ics]);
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
        setFileName(res.fileName ?? f.name);
        if (res.error) setError(res.error);
      } catch {
        setError("Could not read the sheet. Try again.");
      }
    });
  };

  const update = (key: string, patch: Partial<PreviewRow>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const blocked = (r: PreviewRow) => r.problems.length > 0 || !r.reportLocal;
  const ready = rows.filter((r) => !blocked(r) && r.foIds.length && r.icNames.length);
  const needPick = rows.filter((r) => !blocked(r) && (!r.foIds.length || !r.icNames.length)).length;
  const bad = rows.filter(blocked).length;
  const bookings = ready.reduce((n, r) => n + r.foIds.length, 0);

  const submit = () => {
    const fd = new FormData();
    fd.set("rows", JSON.stringify(ready));
    setError("");
    setOk("");
    start(async () => {
      try {
        const res = await book(fd);
        const gone = new Set(res.booked);
        setRows((rs) => rs.filter((r) => !gone.has(r.key)));
        setFailed(Object.fromEntries(res.failed.map((f) => [f.key, f.message])));
        if (res.failed.length) setError(res.message);
        else setOk(res.message);
      } catch {
        setError("Booking failed. Nothing may have been saved; refresh the page and check the list.");
      }
    });
  };

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div className={u.top}>
        <div className={s.card}>
          <div className={u.step}>Step 1 · Upload</div>
          <div className={u.drop}>
            <span className={u.dropIcon} aria-hidden="true">📄</span>
            <div className={u.dropText}>
              <div className={u.dropName}>{fileName || "Choose an Excel or CSV file"}</div>
              <div className={s.small} style={{ color: "#475569" }}>{busy ? "Reading the sheet and working out road times…" : rows.length ? `${rows.length} rows read` : ".xlsx or .csv, one business per row"}</div>
            </div>
            <label className={s.field} style={{ fontWeight: 600 }}>
              Reporting date
              <input type="date" value={day} onChange={(e) => { setDay(e.target.value); read(file, e.target.value); }} />
            </label>
            <label className={`${s.btn} ${s.ghost}`} style={{ cursor: "pointer" }}>
              {fileName ? "Change file" : "Choose file"}
              <input
                type="file"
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
          <p className={s.small} style={{ margin: 0, color: "#475569" }}>
            Sheet columns: <b>Business name</b>, <b>City</b>, <b>Geo location</b> (lat, long, a Google Maps link or an address), <b>Rigs</b>, <b>Business start time</b>. Optional: <b>FO</b>, <b>IC</b>, <b>Date</b>, <b>Note</b>.
          </p>
        </div>

        <div className={s.card}>
          <div className={`${u.step} ${u.stepGreen}`}>How reporting time is set</div>
          <div className={u.formula}>
            <span className={u.term}>Business start</span><b>−</b><span className={u.term}>Total time</span><b>=</b><span className={u.termResult}>FO reporting</span>
          </div>
          <p className={s.small} style={{ margin: 0, color: "#475569" }}>
            Total time = Google Maps road time from the city hub + <b>75 min</b> (30 min items at hub + 45 min buffer).
          </p>
          <p className={s.small} style={{ margin: 0, color: "#475569" }}>
            Hub locations (from Hub Overview): {hubs.map((h) => `${h.city}${h.hasSpot ? "" : " (no location)"}`).join(" · ") || "none found"}
          </p>
          {mapsSource === "free" && <p className={s.muted} style={{ fontSize: "0.85rem" }}>Drive times come from the free OpenStreetMap service (no live traffic).</p>}
        </div>
      </div>

      {error && <p className={s.error}>{error}</p>}
      {ok && <p className={s.ok}>{ok}</p>}

      {rows.length > 0 && (
        <div className={`${s.card} ${u.tableCard}`}>
          <div className={u.tableHead}>
            <div>
              <div className={u.step}>Step 2 · Check and book</div>
              <div className={s.small} style={{ color: "#475569", marginTop: 2 }}>Change any FO, Ops in-charge or reporting time before booking.</div>
            </div>
            <div className={u.counts}>
              <span className={`${u.count} ${u.cReady}`}><b>{ready.length}</b>Ready</span>
              <span className={`${u.count} ${u.cNeed}`}><b>{needPick}</b>Need FO / IC</span>
              <span className={`${u.count} ${u.cBad}`}><b>{bad}</b>Can&apos;t book</span>
            </div>
          </div>
          <div className={u.scroll}>
            <table className={u.table}>
              <thead>
                <tr>
                  {["#", "Business", "Rigs", "Other items", "Business start", "Road", "Total time", "FO reporting", "FO(s)", "Ops in-charge"].map((h) => <th key={h}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isBad = blocked(r);
                  const why = [...r.problems, ...(failed[r.key] ? [failed[r.key]] : [])];
                  return (
                    <tr key={r.key} className={isBad || failed[r.key] ? u.bad : undefined}>
                      <td className={u.num}>{r.line}</td>
                      <td>
                        <div className={u.biz}>{r.business || "—"}</div>
                        <div className={u.sub}>{r.city}{r.hubName && r.hubName.toLowerCase() !== r.city.toLowerCase() ? ` · ${r.hubName} hub` : ""}</div>
                        {why.map((p) => <div key={p} className={u.problem}>✕ {p}</div>)}
                        {r.manualTime && r.roadMin === undefined && (
                          <div className={u.sub} style={{ color: "#b45309", fontWeight: 600 }}>
                            No road time for this address: type the FO reporting time, or put a lat, long or Maps link in the sheet.
                          </div>
                        )}
                        {r.note && <div className={u.sub}>{r.note}</div>}
                      </td>
                      <td>
                        <div className={u.rigs}>{r.rigs}</div>
                        {r.foIds.length > 1 && <div className={u.split}>{share(r.rigs, r.foIds.length).join(" + ")}</div>}
                      </td>
                      <td className={u.items}>
                        <div>🔋 Power bank <b>{perRig("pb") * r.rigs}</b> · 💾 SD <b>{perRig("sd") * r.rigs}</b></div>
                        <div>📱 Phone <b>{perRig("phone") * r.rigs}</b> · 🔌 Cables <b>{cablesPerRig * r.rigs}</b></div>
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
                      <td><Pick options={fos} value={r.foIds} onChange={(v) => update(r.key, { foIds: v })} empty="Choose FO(s)" /></td>
                      <td><Pick options={icOptions} value={r.icNames} onChange={(v) => update(r.key, { icNames: v })} empty="Choose IC(s)" ic /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className={u.foot}>
            <button type="button" className={`${s.btn} ${u.bigBtn}`} disabled={!bookings || busy} onClick={submit}>
              {busy ? "Working…" : `Book ${bookings} FO${bookings === 1 ? "" : "s"}`}
            </button>
            <span className={s.small} style={{ color: "#475569" }}>One booking per FO. Rows that need an FO, an IC or a location are left out until fixed.</span>
            <span className={u.footNote}>Items per rig: {perRig("pb")} power banks · {perRig("sd")} SD · {perRig("phone")} phone · {cablesPerRig} cables</span>
          </div>
        </div>
      )}
    </div>
  );
}
