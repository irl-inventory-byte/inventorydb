import Link from "next/link";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import {
  KIT_PER_RIG,
  QC_TRACKER_BOOK_ROLES,
  QC_TRACKER_IM_ROLES,
  QC_TRACKER_QC_ROLES,
  QC_TRACKER_ROLES,
  STAGE_LABEL,
  STAGE_TONE,
  BOOKING_DEADLINE_HOUR,
  filterBookings,
  isLateFo,
  isOpen,
  kitCounts,
  rigList,
  SD_CARD_NOTE,
  stageOf,
  toLocalInput,
  trackerStats,
} from "@/lib/qc-tracker";
import type { QcBooking, Role } from "@/lib/schema";
import { getStore } from "@/lib/store";
import { formatIst, istDay } from "@/lib/time";
import DownloadExcel from "../item-status/DownloadExcel";
import { cancelBooking, createBooking, editBooking, imStep, issueAssets, prepareBooking, pullBack } from "./actions";
import FoPicker from "./FoPicker";
import KitFields from "./KitFields";
import s from "./tracker.module.css";

type View = "ops" | "qc" | "im" | "records";
const VIEWS: { key: View; label: string; roles: Role[] }[] = [
  { key: "ops", label: "Ops (IC)", roles: QC_TRACKER_BOOK_ROLES },
  { key: "qc", label: "QC team", roles: QC_TRACKER_QC_ROLES },
  { key: "im", label: "IM team", roles: QC_TRACKER_IM_ROLES },
  { key: "records", label: "Records & Excel", roles: QC_TRACKER_ROLES },
];
const HOME: Partial<Record<Role, View>> = { ic: "ops", qc: "qc", im: "im", admin: "ops" };

/** Read once per request (a plain helper keeps the render-purity lint quiet; the page is dynamic anyway). */
function nowMs() {
  return new Date().getTime();
}
const t = (v: string) => (v ? Date.parse(v) : NaN);
const time = (v: string) => (v ? formatIst(v) : "—");
const minsAgo = (v: string, now: number) => Math.max(0, Math.round((now - t(v)) / 60_000));

function Chip({ b, now }: { b: QcBooking; now: number }) {
  const st = stageOf(b, now);
  let text = STAGE_LABEL[st];
  if (st === "waiting") text = `FO waiting ${minsAgo(b.reported_at, now)} min`;
  return <span className={`${s.chip} ${s[STAGE_TONE[st]]}`}>{text}</span>;
}

function Steps({ b }: { b: QcBooking }) {
  const steps: [string, boolean][] = [
    ["Booked", true],
    ["QC prepare", !!b.rig_ids],
    ["Ready", !!b.ready_at],
    ["FO reported", !!b.reported_at],
    ["Handover", !!b.hand_at],
    ["Issued", !!b.issued_at],
    ["Clear out", !!b.exit_at],
  ];
  return (
    <div className={s.steps}>
      {steps.map(([label, done]) => (
        <span key={label} className={done ? s.done : undefined}>{label}</span>
      ))}
    </div>
  );
}

export default async function QcTrackerPage({ searchParams }: PageProps<"/qc-tracker">) {
  const user = await requireRole(...QC_TRACKER_ROLES);
  const sp = await searchParams;
  const tabs = VIEWS.filter((v) => v.roles.includes(user.role));
  const asked = one(sp.view) as View;
  const view: View = tabs.some((v) => v.key === asked) ? asked : (HOME[user.role] ?? "records");
  const ok = one(sp.ok);
  const error = one(sp.error);

  const store = getStore();
  const [rows, hubs, people] = await Promise.all([store.list("qc_tracker"), store.list("hubs"), store.list("people")]);
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const now = nowMs();
  const today = istDay(now);
  const byReport = (a: QcBooking, b: QcBooking) => t(a.report_at) - t(b.report_at);

  return (
    <main className={s.page}>
      <p className={s.muted}><Link href="/">← Home</Link></p>
      <h1>QC checker tracker</h1>
      <p className={s.muted}>Ops books rigs for an FO → QC sets the rigs aside and marks ready → IM records FO reported, handover and assets issued.</p>
      <nav className={s.tabs}>
        {tabs.map((v) => (
          <Link key={v.key} href={`/qc-tracker?view=${v.key}`} className={`${s.tab} ${v.key === view ? s.tabOn : ""}`}>{v.label}</Link>
        ))}
      </nav>
      {ok && <p className={s.ok}>{ok}</p>}
      {error && <p className={s.error}>{error}</p>}

      {view === "ops" && <OpsView rows={rows} hubs={hubs} people={people} hubName={hubName} now={now} />}
      {view === "qc" && <QcView rows={rows.filter((b) => isOpen(b) && !b.reported_at).sort(byReport)} all={rows} hubName={hubName} now={now} today={today} />}
      {view === "im" && <ImView rows={rows} hubName={hubName} now={now} today={today} />}
      {view === "records" && <RecordsView rows={rows} hubs={hubs} hubName={hubName} now={now} sp={sp} today={today} />}
    </main>
  );
}

/* ---------------- Ops ---------------- */

type HubRow = { hub_id: string; name: string; active: string };
type PersonRow = { person_id: string; name: string; role: string; active: string; mobile?: string };

function BookingFields({ hubs, people, b }: { hubs: HubRow[]; people: PersonRow[]; b?: QcBooking }) {
  const fos = people.filter((p) => (p.role === "fo" || p.role === "ifo") && p.active !== "false").sort((a, c) => a.name.localeCompare(c.name));
  return (
    <div className={s.grid}>
      <label className={s.field}>FO (name as per Aadhaar)
        <FoPicker fos={fos.map((p) => ({ id: p.person_id, label: `${p.name}${p.mobile ? ` · ${p.mobile}` : ""}` }))} initial={b?.fo_id} />
      </label>
      <label className={s.field}>Location
        <select name="hub" required defaultValue={b?.hub ?? ""}>
          <option value="" disabled>Choose the location</option>
          {hubs.filter((h) => h.active !== "false").map((h) => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
        </select>
      </label>
      <label className={s.field}>Number of rigs
        <input name="rigs" type="number" min={1} max={20} required defaultValue={b?.rigs ?? "1"} />
      </label>
      <label className={s.field}>FO reporting time
        <input name="report_at" type="datetime-local" required defaultValue={b ? toLocalInput(b.report_at) : ""} />
      </label>
      <label className={s.field}>Business start time
        <input name="business_at" type="datetime-local" defaultValue={b ? toLocalInput(b.business_at) : ""} />
      </label>
      <label className={s.field}>Note
        <input name="note" maxLength={500} defaultValue={b?.note ?? ""} placeholder="Anything QC or the IM should know" />
      </label>
      <div className={s.span3}>
        <KitFields
          kit={KIT_PER_RIG}
          initial={b ? kitCounts(b) : KIT_PER_RIG.map((k) => k.perRig)}
          touched={!!b?.kit?.replace(/;/g, "")}
        />
        <p className={`${s.muted} ${s.small}`} style={{ marginTop: 6 }}>* Note: {SD_CARD_NOTE}</p>
      </div>
    </div>
  );
}

function OpsView({ rows, hubs, people, hubName, now }: { rows: QcBooking[]; hubs: HubRow[]; people: PersonRow[]; hubName: Map<string, string>; now: number }) {
  const weekAgo = now - 7 * 86_400_000;
  const mine = rows
    .filter((b) => isOpen(b) || t(b.report_at) >= weekAgo)
    .sort((a, b) => t(b.report_at) - t(a.report_at));
  return (
    <>
      <form action={createBooking} className={s.card}>
        <h2 style={{ margin: 0 }}>New booking</h2>
        <BookingFields hubs={hubs} people={people} />
        <p className={`${s.muted} ${s.small}`}>
          Kit counts follow the number of rigs; change any of them if this FO needs a different number. Bookings made after {BOOKING_DEADLINE_HOUR}:00 the day before the FO reports are marked &ldquo;Late booking&rdquo;. FO not on the list? Add them in Manage people.
        </p>
        <div className={s.row}><button className={s.btn}>Book items</button></div>
      </form>

      <h2>Bookings (open, and the last 7 days)</h2>
      {!mine.length && <p className={s.muted}>No bookings yet.</p>}
      {mine.map((b) => {
        const canChange = isOpen(b) && !b.reported_at;
        return (
          <div key={b.booking_id} className={s.ticket}>
            <div className={s.ticketTop}>
              <div>
                <b>{b.fo_name}</b> · {b.rigs} rig{b.rigs === "1" ? "" : "s"} · {hubName.get(b.hub) ?? b.hub}
                <br />
                <span className={`${s.muted} ${s.small}`}>
                  Reporting {time(b.report_at)} · Booked by {b.created_by_name} {time(b.created_at)}
                  {b.late_booking === "yes" ? " · Late booking" : ""}
                  {b.edit_count !== "0" && b.edit_count ? ` · Edited ${b.edit_count}×` : ""}
                </span>
              </div>
              <Chip b={b} now={now} />
            </div>
            <Steps b={b} />
            {rigList(b).length > 0 && <p className={`${s.muted} ${s.small}`}>Rigs: {rigList(b).join(", ")}</p>}
            {b.cancel_reason && <p className={`${s.muted} ${s.small}`}>Cancelled by {b.cancel_by}: {b.cancel_reason}</p>}
            {canChange && (
              <div className={s.row} style={{ alignItems: "flex-start" }}>
                <details className={s.disclosure}>
                  <summary>Edit</summary>
                  <form action={editBooking} className={s.card} style={{ marginTop: 8 }}>
                    <input type="hidden" name="id" value={b.booking_id} />
                    <BookingFields hubs={hubs} people={people} b={b} />
                    <label className={s.field}>Reason for the edit
                      <input name="reason" required maxLength={300} />
                    </label>
                    <div className={s.row}><button className={`${s.btn} ${s.sm}`}>Save edit</button></div>
                  </form>
                </details>
                <details className={s.disclosure}>
                  <summary style={{ color: "var(--error-text)" }}>Cancel booking</summary>
                  <form action={cancelBooking} className={s.row} style={{ marginTop: 8 }}>
                    <input type="hidden" name="id" value={b.booking_id} />
                    <input name="reason" required maxLength={300} placeholder="Reason" className={s.input} />
                    <button className={`${s.btn} ${s.danger} ${s.sm}`}>Cancel booking</button>
                  </form>
                </details>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/* ---------------- QC ---------------- */

async function qcStock(all: QcBooking[]) {
  const store = getStore();
  const [items, checks] = await Promise.all([store.forTypes(["rig"]).list("items"), store.list("qc_checks")]);
  const latest = new Map<string, { at: number; status: string }>();
  for (const c of checks) {
    const at = Date.parse(c.recorded_at);
    const prev = latest.get(c.item_id);
    if (!prev || at >= prev.at) latest.set(c.item_id, { at, status: c.qc_status });
  }
  const aside = new Set(all.filter(isOpen).flatMap(rigList));
  return items.filter(
    (i) => i.item_type === "rig" && ["in_stock", "with_qc"].includes(i.status) && latest.get(i.item_id)?.status === "pass" && !aside.has(i.item_id),
  ).length;
}

async function QcView({ rows, all, hubName, now, today }: { rows: QcBooking[]; all: QcBooking[]; hubName: Map<string, string>; now: number; today: string }) {
  const free = await qcStock(all);
  const neededToday = rows
    .filter((b) => istDay(t(b.report_at)) <= today && !b.ready_at)
    .reduce((n, b) => n + (Number(b.rigs) || 0), 0);
  return (
    <>
      <div className={s.stats}>
        <div className={s.stat}><b>{free}</b><span>QC-passed rigs free (in stock or with QC)</span></div>
        <div className={s.stat}><b>{neededToday}</b><span>Rigs still to prepare for today</span></div>
        <div className={s.stat}><b style={{ color: free >= neededToday ? "var(--ok-text)" : "var(--error-text)" }}>{free >= neededToday ? "Enough" : "Short"}</b><span>Stock for today</span></div>
      </div>
      <h2>To prepare, soonest first</h2>
      {!rows.length && <p className={s.muted}>Nothing to prepare.</p>}
      {rows.map((b) => {
        const n = Number(b.rigs) || 0;
        const have = rigList(b);
        const due = Math.round((t(b.report_at) - now) / 60_000);
        return (
          <div key={b.booking_id} className={s.ticket}>
            <div className={s.ticketTop}>
              <div>
                <b>{b.fo_name}</b> · {n} rig{n === 1 ? "" : "s"} · {hubName.get(b.hub) ?? b.hub}
                <br />
                <span className={`${s.muted} ${s.small}`}>Booked by {b.created_by_name} · Reporting {time(b.report_at)}{b.note ? ` · Note: ${b.note}` : ""}</span>
              </div>
              <div className={s.row}>
                <Chip b={b} now={now} />
                {!b.ready_at && due > 0 && due < 24 * 60 && <span className={`${s.chip} ${s.amber}`}>Reports in {due >= 60 ? `${Math.floor(due / 60)} h ${due % 60} min` : `${due} min`}</span>}
              </div>
            </div>
            <Steps b={b} />
            <form action={prepareBooking} style={{ display: "grid", gap: 8 }}>
              <input type="hidden" name="id" value={b.booking_id} />
              <div className={s.rigs}>
                {Array.from({ length: n }, (_, i) => (
                  <label key={i} className={s.field}>Rig {i + 1}: rig ID
                    <input name="rig" defaultValue={have[i] ?? ""} placeholder="Scan or type" autoComplete="off" />
                  </label>
                ))}
              </div>
              <div className={s.kit}>
                {kitCounts(b).map((c, i) => <div key={KIT_PER_RIG[i].key}>{KIT_PER_RIG[i].name}<br /><b>{c}</b></div>)}
              </div>
              <p className={`${s.muted} ${s.small}`}>Only rigs whose latest QC result is Pass and that are in stock or with QC are accepted. A rig can be set aside for one booking only.</p>
              <div className={s.row}>
                <button className={`${s.btn} ${s.ghost}`} name="ready" value="0">Save rig IDs</button>
                <button className={s.btn} name="ready" value="1">{b.ready_at ? "Save and keep ready" : "Mark ready"}</button>
              </div>
            </form>
            {have.length > 0 && (
              <form action={pullBack}>
                <input type="hidden" name="id" value={b.booking_id} />
                <button className={`${s.btn} ${s.danger} ${s.sm}`}>Pull back rigs</button>
              </form>
            )}
          </div>
        );
      })}
    </>
  );
}

/* ---------------- IM ---------------- */

function ImView({ rows, hubName, now, today }: { rows: QcBooking[]; hubName: Map<string, string>; now: number; today: string }) {
  // Everything not finished, plus today's finished ones.
  const list = rows
    .filter((b) => !b.cancel_at && (isOpen(b) || (b.issued_at && !b.exit_at) || istDay(t(b.report_at)) === today))
    .sort((a, b) => t(a.report_at) - t(b.report_at));
  const todays = rows.filter((b) => !b.cancel_at && istDay(t(b.report_at)) === today);
  const waiting = rows.filter((b) => !b.cancel_at && b.reported_at && !b.issued_at && !b.leave_at).length;
  const st = trackerStats(todays, now);
  const step = (b: QcBooking, value: string, label: string, ghost = false) => (
    <form action={imStep}>
      <input type="hidden" name="id" value={b.booking_id} />
      <input type="hidden" name="step" value={value} />
      <button className={`${s.btn} ${s.sm} ${ghost ? s.ghost : ""}`}>{label}</button>
    </form>
  );
  return (
    <>
      <div className={s.stats}>
        <div className={s.stat}><b>{todays.length}</b><span>FOs booked for today</span></div>
        <div className={s.stat}><b>{waiting}</b><span>FOs waiting now</span></div>
        <div className={s.stat}><b>{st.avgWait === null ? "—" : `${st.avgWait} min`}</b><span>Avg FO wait today (reported → issued)</span></div>
      </div>
      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead><tr><th>FO</th><th>Reporting</th><th>Rigs</th><th>Status</th><th>Next step</th></tr></thead>
          <tbody>
            {!list.length && <tr><td colSpan={5} className={s.muted}>No FOs to handle.</td></tr>}
            {list.map((b) => (
              <tr key={b.booking_id}>
                <td><b>{b.fo_name}</b><br /><span className={`${s.muted} ${s.small}`}>{b.fo_phone} · {hubName.get(b.hub) ?? b.hub}</span></td>
                <td>{time(b.report_at)}</td>
                <td>{rigList(b).join(", ") || `${b.rigs} (not set aside yet)`}</td>
                <td><Chip b={b} now={now} />{isLateFo(b) && <> <span className={`${s.chip} ${s.red}`}>Late FO</span></>}</td>
                <td>
                  <div className={s.row}>
                    {!b.reported_at && !b.leave_at && step(b, "reported", "FO reported")}
                    {!b.hand_at && !b.leave_at && step(b, "leave", "FO on leave", true)}
                    {b.reported_at && !b.hand_at && !b.leave_at && (b.ready_at ? step(b, "handover", "Start handover") : <span className={`${s.muted} ${s.small}`}>Waiting for QC</span>)}
                    {b.hand_at && !b.issued_at && (
                      <form action={issueAssets}>
                        <input type="hidden" name="id" value={b.booking_id} />
                        <button className={`${s.btn} ${s.sm}`}>Assets issued</button>
                      </form>
                    )}
                    {b.issued_at && !b.exit_at && step(b, "exit", "FO clear out", true)}
                    {(b.exit_at || b.leave_at) && <span className={`${s.muted} ${s.small}`}>Done</span>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={`${s.muted} ${s.small}`}>&ldquo;Assets issued&rdquo; also records the rigs as sent to the FO in the inventory, and emails the FO the receipt, same as Send items. &ldquo;FO clear out&rdquo; closes the booking; take returned rigs back on Receive items.</p>
    </>
  );
}

/* ---------------- Records ---------------- */

function RecordsView({ rows, hubs, hubName, now, sp, today }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
}) {
  const monthStart = `${today.slice(0, 8)}01`;
  const from = one(sp.from) || monthStart;
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const q = one(sp.q) || "";
  const shown = filterBookings(rows, { from, to, hub, q }).sort((a, b) => t(b.report_at) - t(a.report_at));
  const st = trackerStats(shown, now);
  const qs = new URLSearchParams({ from, to, ...(hub ? { hub } : {}), ...(q ? { q } : {}) });
  return (
    <>
      <form className={s.card} method="get">
        <input type="hidden" name="view" value="records" />
        <div className={s.grid}>
          <label className={s.field}>From (reporting date)<input type="date" name="from" defaultValue={from} /></label>
          <label className={s.field}>To<input type="date" name="to" defaultValue={to} /></label>
          <label className={s.field}>Location
            <select name="hub" defaultValue={hub}>
              <option value="">All locations</option>
              {hubs.map((h) => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
            </select>
          </label>
        </div>
        <div className={s.row}>
          <input name="q" defaultValue={q} list="qc-fo-names" autoComplete="off" placeholder="Search FO name, phone or rig ID" className={s.input} style={{ flex: "1 1 220px", maxWidth: 320 }} />
          <datalist id="qc-fo-names">
            {[...new Set(rows.map((b) => b.fo_name.trim()).filter(Boolean))]
              .sort((a, c) => a.localeCompare(c))
              .map((name) => <option key={name} value={name} />)}
          </datalist>
          <button className={`${s.btn} ${s.ghost}`}>Show</button>
          <DownloadExcel href={`/api/qc-tracker?${qs}`} label="Download in Excel" style={{ padding: "8px 14px", border: "1px dashed currentColor", borderRadius: 8, fontWeight: 600 }} />
        </div>
      </form>
      <div className={s.stats}>
        <div className={s.stat}><b>{st.bookings}</b><span>Bookings ({st.rigs} rigs)</span></div>
        <div className={s.stat}><b>{st.issued}</b><span>Issued</span></div>
        <div className={s.stat}><b>{st.lateFos}</b><span>Late FOs</span></div>
        <div className={s.stat}><b>{st.noShows}</b><span>Not reported (no-shows)</span></div>
        <div className={s.stat}><b>{st.lateBookings}</b><span>Late bookings</span></div>
        <div className={s.stat}><b>{st.cancelled}</b><span>Cancelled</span></div>
        <div className={s.stat}><b>{st.avgPrep === null ? "—" : `${st.avgPrep} min`}</b><span>Avg booked → QC ready</span></div>
        <div className={s.stat}><b>{st.avgWait === null ? "—" : `${st.avgWait} min`}</b><span>Avg FO wait (reported → issued)</span></div>
      </div>
      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead><tr><th>FO</th><th>Ops</th><th>Booked</th><th>QC ready</th><th>Reported</th><th>Issued</th><th>Rig IDs</th><th>Status</th></tr></thead>
          <tbody>
            {!shown.length && <tr><td colSpan={8} className={s.muted}>No bookings for these filters.</td></tr>}
            {shown.slice(0, 300).map((b) => (
              <tr key={b.booking_id}>
                <td><b>{b.fo_name}</b><br /><span className={`${s.muted} ${s.small}`}>{hubName.get(b.hub) ?? b.hub} · reporting {time(b.report_at)}</span></td>
                <td>{b.created_by_name}</td>
                <td>{time(b.created_at)}{b.late_booking === "yes" && <><br /><span className={`${s.chip} ${s.amber}`}>Late booking</span></>}</td>
                <td>{time(b.ready_at)}{b.ready_by && <><br /><span className={`${s.muted} ${s.small}`}>{b.ready_by}</span></>}</td>
                <td>{time(b.reported_at)}{isLateFo(b) && <><br /><span className={`${s.chip} ${s.red}`}>Late FO</span></>}</td>
                <td>{time(b.issued_at)}{b.issued_by && <><br /><span className={`${s.muted} ${s.small}`}>{b.issued_by}</span></>}</td>
                <td>{rigList(b).join(", ") || "—"}</td>
                <td><Chip b={b} now={now} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown.length > 300 && <p className={s.muted}>Showing the newest 300 of {shown.length}. The Excel has all of them.</p>}
    </>
  );
}
