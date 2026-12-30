import FlaggedOfficers from "./FlaggedOfficers";
import visits from "./fo-visits.module.css";
import ReturnHistory from "./ReturnHistory";
import { BookingOfficer, SingleBooking } from "./BookingReview";
import { bookingFo, cityOfHub, type BookingFo, type Location } from "./booking-roster";
import { bookingCityKey } from "@/lib/booking-sheet";
import CycleTimes from "./CycleTimes";
import AnalyticsFilters from './AnalyticsFilters';
import { ticketOverview } from './analytics-overview';
import { selectedPeriod, validAnalyticsFilters } from './analytics-period';
import TicketSummary from "./TicketSummary";
import { cycleTimes } from "./cycle-times";
import ConfirmHandover from "./ConfirmHandover";
import ReportingAlert from "./ReportingAlert";
import { reportingList } from "./reporting-list";
import IssuedTicket from "./IssuedTicket";
import { replacementNeeded } from "@/lib/rig-replacement";
import { allocationSlots, needsReassignment, pendingSwaps, recoverPartialReturns, reservations, swapVersion } from "@/lib/qc-swaps";
import HeldAccessories from "./HeldAccessories";
import { heldAccessories, type HeldAccessory } from "@/lib/qc-return";
import RigActions from "./RigActions";
import ReassignRig from "./ReassignRig";
import { allocationVersion, canReassign } from "@/lib/qc-cycle";
import IcNumber from "./IcNumber";
import { canReturnIssued, returnVersion, currentAllocations, autoCancelled, handoverConflict, handoverOwner } from "@/lib/qc-cycle";
import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import { Fragment } from "react";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import {
  KIT_PER_RIG,
  QC_TRACKER_BOOK_ROLES,
  preparationStarted,
  QC_TRACKER_IM_ROLES,
  QC_TRACKER_QC_ROLES,
  QC_TRACKER_ROLES,
  STAGE_TONE,
  BOOKING_DEADLINE_HOUR,
  filterBookings,
  RECORD_TEXT_FILTERS,
  isLateFo,
  LATE_FO_GRACE_MIN,
  minutesBetween,
  activeBooking, isOpen,
  awaitingRigs, preparationOrder,
  kitCounts,
  needsQc,
  rigList,
  SD_CARD_NOTE,
  stageOf,
  toLocalInput,
  trackerStats, foAttendance,
  CANCEL_REASONS,
  LATE_CLEARED_KEY,
  lateCounts,
  REPEAT_LATE_MIN,
  businessOf,
  siteOf,
  roadOf,
  bookingNoteText,
  minutesText,
  imPreparesFor,
  stageLabel,
  LATE_COMMENT_DUE,
  lateCommentState,
  lateCommentDue,
  activeFieldPerson, matchesBookedOfficer,
} from "@/lib/qc-tracker";
import type { QcBooking, Role } from "@/lib/schema";
import { latestQcMap, rigState } from "@/lib/rig-state";
import { getStore } from "@/lib/store";
import { formatIst, istDay, istTimestamp } from "@/lib/time";
import DownloadExcel from "../item-status/DownloadExcel";
import {
  cancelBooking, cancelSelected, clearLateAlerts, createBooking, createBulkBookings, editBooking, imCancel, imStep,
  prepareBooking, startPrep, previewBookingSheet, bookSheetRows, saveLateComment,
} from "./actions";
import UploadBooking from "./UploadBooking";
import { icForEmail, sameCity } from "@/lib/booking-sheet";
import { readHubSheet, parseLatLng } from "@/lib/hub-sheet";
import { mapsSource } from "@/lib/route-time";
import { minuteSeconds } from "./TimeColumns";
import {analyticsData, analyticsTeams, groupBy} from "./analytics-data";
import AnalyticsMore from "./AnalyticsMore";
import AutoSubmit from "./AutoSubmit";
import BulkBooking from "./BulkBooking";
import ConfirmButton from "./ConfirmButton";
import OnceButton from "./OnceButton";
import DateTimeField from "./DateTimeField";
import { BookingClock } from "./BookingClock";
import FoPicker from "./FoPicker";
import TicketQueue, { PrepDialog, QcPrepButtons } from "./TicketQueue";
import RefreshButton from "./RefreshButton";
import KitFields from "./KitFields";
import s from "./tracker.module.css";

type View = "ops" | "qc" | "im" | "records" | "fo" | "analytics";
const VIEWS: { key: View; label: string; roles: Role[] }[] = [
  { key: "ops", label: "Ops bookings", roles: QC_TRACKER_ROLES },
  { key: "qc", label: "QC team", roles: QC_TRACKER_QC_ROLES },
  { key: "im", label: "IM team", roles: QC_TRACKER_IM_ROLES },
  // Ops booking details are shared. Only Admin and IC get the booking controls.
  { key: "records", label: "Cycle records", roles: QC_TRACKER_ROLES },
  // Reports open to every role (user, 2026-12-16); only Admin and Ops (IC) can write late reasons.
  { key: "fo", label: "FO analytics", roles: QC_TRACKER_ROLES },
  { key: "analytics", label: "Analytics", roles: QC_TRACKER_ROLES },
];
const HOME: Partial<Record<Role, View>> = { ic: "ops", qc: "qc", im: "im", admin: "ops" };

/** Read once per request (a plain helper keeps the render-purity lint quiet; the page is dynamic anyway). */
function nowMs() {
  return new Date().getTime();
}
const t = (v: string) => (v ? Date.parse(v) : NaN);
const time = (v: string) => (v ? formatIst(v) : "—");
const STEP_TIME = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const prepTime = (v: string) => Number.isFinite(t(v)) ? STEP_TIME.format(t(v)) : "—";
const STEP_DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
/** A step's time on two lines: "11 Dec" then "5:36:12 pm". */
const stepWhen = (v: string) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? <>{v}</> : <>{STEP_DAY.format(d)}<br />{STEP_TIME.format(d)}</>;
};
const minsAgo = (v: string, now: number) => Math.max(0, (now - t(v)) / 60_000);

function Chip({ b, now, byIm = false }: { b: QcBooking; now: number; byIm?: boolean }) {
  const st = stageOf(b, now);
  let text = stageLabel(st, byIm);
  if (st === "waiting") text = `FO waiting ${minuteSeconds(minsAgo(b.reported_at, now))}`;
  return <span className={`${s.chip} ${s[STAGE_TONE[st]]}`} data-stage-badge data-issued={st === "issued" ? "" : undefined}>{text}</span>;
}

/** Each step with the time it happened ("—" not yet). Rig-less bookings skip QC. */
function Steps({ b, byIm = false }: { b: QcBooking; byIm?: boolean }) {
  const qc = needsQc(b);
  const steps: [string, string, boolean][] = [
    ["Booked", b.created_at, true],
    [byIm ? "IM prepare" : "QC prepare", qc ? b.prep_at : "", qc ? !!b.prep_at : true],
    ["Ready", qc ? b.ready_at : "", qc ? !!b.ready_at : true],
    ["FO reported", b.reported_at, !!b.reported_at],
    ["Asset handover - start", b.hand_at, !!b.hand_at],
    ["Asset issue", b.issued_at, !!b.issued_at],
    ["Asset handover - complete", b.confirmed_at, !!b.confirmed_at],
    ["Clear out", b.exit_at, !!b.exit_at],
  ];
  return (
    <div className={s.steps}>
      {steps.map(([label, at, done]) => (
        <div key={label} className={`${s.step} ${done ? s.done : ""}`}>
          <span className={s.dot} aria-hidden>{done ? "✓" : ""}</span>
          <span className={s.stepLabel}>{label}</span>
          <span className={s.stepTime}>
            {at ? stepWhen(at) : done ? "Not needed" : "—"}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Per page: small heading over the title, the title, and the heading colour. */
const HEAD: Record<View, { eyebrow: string; title: string; tone: string }> = {
  ops: { eyebrow: "Step 01 · Ops team", title: "Plan allocations", tone: "var(--link-text)" },
  qc: { eyebrow: "Step 02 · QC team", title: "Prepare rigs and stock", tone: "var(--ok-text)" },
  im: { eyebrow: "Step 03 · IM team", title: "Issue assets to FOs", tone: "var(--warn-text)" },
  records: { eyebrow: "Admin · Reports", title: "Cycle records", tone: "var(--muted-text)" },
  fo: { eyebrow: "Admin · Reports", title: "FO analytics", tone: "var(--muted-text)" },
  analytics: { eyebrow: "Admin · Reports", title: "Analytics", tone: "var(--muted-text)" },
};

/** Cancel reason: a dropdown plus details ("Other" needs the details). */
function CancelFields() {
  return (
    <>
      <select name="reason_pick" required defaultValue="" className={s.input}>
        <option value="" disabled>Reason</option>
        {CANCEL_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
      </select>
      <input name="reason_text" maxLength={300} placeholder="Details (needed for Other)" className={s.input} />
    </>
  );
}

function AdminCancel({ b, from }: { b: QcBooking; from: "ops" | "qc" | "im" }) {
  if (!activeBooking(b)) return null;
  return (
    <details className={s.disclosure}>
      <summary style={{ color: "var(--error-text)" }}>Cancel ticket</summary>
      <form action={from === "im" ? imCancel : cancelBooking}
        data-ticket-action={from === "ops" ? undefined : from === "im" ? "imCancel" : "cancelBooking"}
        className={s.row} style={{ marginTop: 8 }}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="from" value={from} />
        <CancelFields />
        <ConfirmButton className={`${s.btn} ${s.danger} ${s.sm}`}
          message={`Cancel ${b.fo_name}'s ticket (${b.booking_id})? This cannot be undone. Issued assets and receipts will not be reversed.`}>
          Confirm cancellation
        </ConfirmButton>
      </form>
    </details>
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
  const [stored, hubs, people, settings] = await Promise.all([
    store.list("qc_tracker"), store.list("hubs"), store.list("people"), store.list("settings").catch(() => []),
  ]);
  const checks = await store.list("qc_checks");
  const rows = currentAllocations(stored, checks).map((b, index) => {
    const original = stored[index];
    if (!original.ready_at || b.ready_at || !isOpen(b)) return b;
    const remaining = new Set(rigList(b));
    return { ...b, releasedAfterQc: rigList(original).filter(id => !remaining.has(id)).join(", ") };
  });
  // Repeat-late FOs: late REPEAT_LATE_MIN+ times, and more often than when an Admin last cleared the alert.
  let cleared: Record<string, number> = {};
  try { cleared = JSON.parse(settings.find((r) => r.key === LATE_CLEARED_KEY)?.value || "{}"); } catch { cleared = {}; }
  const foName = new Map(rows.map((b) => [b.fo_id, b.fo_name]));
  const lateFos = [...lateCounts(rows)]
    .filter(([fo, n]) => n >= REPEAT_LATE_MIN && n > (cleared[fo] ?? 0))
    .map(([fo, n]) => ({ fo, n, name: foName.get(fo) ?? fo }))
    .sort((a, b) => b.n - a.n);
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const now = nowMs();
  const today = istDay(now);
  const byReport = preparationOrder;
  const todays = rows.filter((b) => !b.cancel_at && istDay(t(b.report_at)) === today);

  // Admin opening the tracker without a team picked: the "Choose your team" screen, with live numbers.
  if (user.role === "admin" && !asked) {
    const free = (await qcStock(rows)).free.size;
    const byIm = imPreparesFor(hubs);
    const toPrepare = rows
      .filter((b) => isOpen(b) && needsQc(b) && !byIm(b) && !b.ready_at && istDay(t(b.report_at)) <= today)
      .reduce((n, b) => n + (Number(b.rigs) || 0), 0);
    const waiting = rows.filter((b) => !b.cancel_at && b.reported_at && !b.issued_at && !b.leave_at).length;
    const notReady = rows.filter((b) => awaitingRigs(b) && !byIm(b)).length;
    return (
      <TeamChooser
        now={now}
        free={free}
        avgWait={trackerStats(todays, now, "seconds").avgWait}
        late={lateFos.length}
        counts={{ ops: rows.filter(activeBooking).length, qc: toPrepare, im: waiting }}
        notReady={notReady}
      />
    );
  }

  const admin = user.role === "admin" && !user.viewOnly;
  const canBook = QC_TRACKER_BOOK_ROLES.includes(user.role) && !user.viewOnly;
  const head = HEAD[view];
  // Reservation conflicts from Send have a separate review screen, not a queue panel.
  const move = one(sp.move) || "";
  if ((view === "qc" || view === "im") && !user.viewOnly && /^IC-\d{1,32}$/.test(move)) {
    return (
      <main className={s.shell}>
        <div className={s.page}>
          <Link href={`/qc-tracker?view=${view}`}>← Back to {view.toUpperCase()} team</Link>
          <h1>Review reservation for {move}</h1>
          <ReassignRig view={view} initialRig={move}
            tickets={rows.filter(canReassign).sort(preparationOrder).map(b=>({
              id:b.booking_id, fo:b.fo_id, name:b.fo_name, hub:b.hub, count:Number(b.rigs), rigs:rigList(b),
              version:allocationVersion(b),
              label:[b.fo_name,hubName.get(b.hub) || b.hub,time(b.report_at),businessOf(b),b.booking_id].filter(Boolean).join(" · "),
            }))} />
        </div>
      </main>
    );
  }
  return (
    <main className={s.shell}>
      <header className={s.band}>
        <div className={s.bandInner}>
          <div className={s.bandTop}>
            {user.role === "admin" ? <Link href="/qc-tracker">← Teams</Link> : <Link href="/">← Home</Link>}
            <span className={s.row}>
              <span className={s.bandClock}>{formatIst(new Date(now).toISOString())}</span>
              <RefreshButton />
            </span>
          </div>
          <div className={s.bandHead}>
            <div>
              <div className={s.eyebrow} style={{ color: head.tone }}>{head.eyebrow}</div>
              <h1 className={view === "im" ? `${s.bandTitle} ${s.imTitle}` : s.bandTitle}>{view === "ops" && !canBook ? "Ops bookings" : head.title}</h1>
            </div>
            {tabs.length > 1 && (
              <nav className={s.bandTabs}>
                {tabs.map((v) => (
                  <Link key={v.key} href={`/qc-tracker?view=${v.key}`} className={`${s.bandTab} ${v.key === view ? s.bandTabOn : ""}`}>{v.label}</Link>
                ))}
              </nav>
            )}
          </div>
          {(view === "qc" || view === "im") && (
            <ol className={s.teamSteps} aria-label={view === "qc" ? "QC preparation steps" : "IM checkout steps"}>
              {(view === "qc" ? ["Start preparing", "Mark ready"] :
                ["FO report", "Asset handover", "Asset issued", "FO clear out"]
              ).map((label, index) => (
                <li key={label}>
                  {index > 0 && <span aria-hidden="true">→</span>}
                  <b aria-hidden="true">{index + 1}</b>
                  {label}
                </li>
              ))}
            </ol>
          )}
          {ok && <p className={s.bandOk}>{ok}</p>}
          {error && <p className={s.bandError}>{error}</p>}
      {lateFos.length > 0 && ((view === "ops" && canBook) || view === "im") && (
            <details className={s.bandAlert}>
              <summary>Repeat-late FOs ({lateFos.length})</summary>
              <div className={s.row} style={{ justifyContent: "space-between" }}>
                <span>Repeat-late FOs (late {REPEAT_LATE_MIN} or more times)</span>
                {user.role === "admin" && (
                  <form action={clearLateAlerts}>
                    <input type="hidden" name="view" value={view} />
                    <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Clear all alerts</button>
                  </form>
                )}
              </div>
              <div className={s.row} style={{ marginTop: 6 }}>
                {lateFos.map((f) => (
                  <span key={f.fo} className={s.row} style={{ gap: 4 }}>
                    {f.name}: late {f.n}×
                    {user.role === "admin" && (
                      <form action={clearLateAlerts}>
                        <input type="hidden" name="view" value={view} />
                        <input type="hidden" name="fo" value={f.fo} />
                        <button className={`${s.btn} ${s.ghost} ${s.sm}`} aria-label={`Clear alert for ${f.name}`}>Clear</button>
                      </form>
                    )}
                  </span>
                ))}
              </div>
            </details>
          )}
        </div>
      </header>
      <div className={s.page} data-view={view}>
      {(view === "qc" || view === "im") && (
        <div className={s.row}>
          <ReportingAlert key={view} team={view} filtered={!!(sp.q || sp.city || sp.from || sp.to || sp.date || sp.loc || sp.team)} account={user.email ?? user.role} initial={reportingList(view, rows, hubs, now, people)} />
          <Link className={`${s.btn} ${s.ghost}`} href="/qc-tracker?view=records&archive=auto">
            Auto-cancelled tickets ({rows.filter(autoCancelled).length})
          </Link>
          <span className={s.muted}>Unsent tickets, including Ready tickets, move to Cycle records at midnight IST at the end of the scheduled reporting day.</span>
        </div>
      )}

      {view === "ops" && (
        <BookingClock initialNow={now}>
          <OpsView admin={admin} canBook={canBook} rows={rows} hubs={hubs} people={people} hubName={hubName} now={now} today={today} sp={sp} lateCount={lateFos.length} />
        </BookingClock>
      )}
      {view === "qc" && (
        <TicketQueue><QcView admin={admin} all={recoverPartialReturns(rows, checks)} hubs={hubs} hubName={hubName} now={now} today={today} sp={sp} byReport={byReport} /></TicketQueue>
      )}
      {view === "im" && <TicketQueue><ImView held={await heldAccessories(store, rows, checks)} owner={handoverOwner(user)} admin={admin} people={people} rows={recoverPartialReturns(rows, checks)} hubs={hubs} hubName={hubName} now={now} today={today} sp={sp} /></TicketQueue>}
      {view === "fo" && <FoAnalyticsView rows={rows} hubs={hubs} hubName={hubName} now={now} sp={sp} today={today} canComment={canBook} isAdmin={user.role === "admin"} />}
      {view === "analytics" && <AnalyticsView rows={rows} hubs={hubs} hubName={hubName} now={now} sp={sp} today={today} />}
      {view === "records" && <RecordsView rows={rows} hubs={hubs} hubName={hubName} now={now} sp={sp} today={today} isAdmin={admin} />}
      </div>
    </main>
  );
}

/* ---------------- Admin: choose your team ---------------- */

const ICON: Record<string, React.ReactNode> = {
  ops: <><rect x="6" y="4" width="12" height="17" rx="2" /><path d="M9 4h6v3H9zM9 12h6M9 16h4" /></>,
  qc: <><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /><path d="M9 12l2 2 4-4" /></>,
  im: <><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></>,
};

function TeamChooser({ now, free, avgWait, late, counts, notReady }: {
  now: number; free: number; avgWait: number | null; late: number; counts: { ops: number; qc: number; im: number }; notReady: number;
}) {
  const teams = [
    { key: "ops", step: "01", title: "Ops team", sub: "Plan allocations", n: counts.ops, l: "active bookings", tone: "var(--link-text)", soft: "var(--selected-bg)" },
    { key: "qc", step: "02", title: "QC team", sub: "Prepare rigs and stock", n: counts.qc, l: "rigs still to prepare", tone: "var(--ok-text)", soft: "var(--ok-bg)" },
    { key: "im", step: "03", title: "IM team", sub: "Issue assets to FOs", n: counts.im, l: "FOs waiting now", tone: "var(--warn-text)", soft: "var(--warn-bg)" },
  ];
  const icon = (k: string, color: string) => (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{ICON[k]}</svg>
  );
  return (
    <main className={s.shell}>
      <header className={`${s.band} ${s.bandTall}`}>
        <div className={s.bandInner}>
          <div className={s.bandTop}>
            <Link href="/">← Home</Link>
            <span className={s.row}>
              <span className={s.bandClock}>{formatIst(new Date(now).toISOString())}</span>
              <RefreshButton />
            </span>
          </div>
          <div className={s.bandHead}>
            <div>
              <div className={s.eyebrow}>QC checkout tracker</div>
              <h1 className={s.chooseTitle}>Choose your team</h1>
              <p className={s.bandSub}>One booking travels Ops → QC → IM.</p>
            </div>
            <div className={s.bandStats}>
              <div><b>{free}</b><span>QC-passed / RTD rigs free</span></div>
              <div><b>{minuteSeconds(avgWait)}</b><span>avg FO wait today</span></div>
              <div><b>{late}</b><span>repeat-late FOs</span></div>
            </div>
          </div>
        </div>
      </header>
      <div className={s.page}>
        <div className={s.teamWrap}>
          <div className={s.relayLine} aria-hidden />
          <div className={s.teamGrid}>
            {teams.map((t) => (
              <Link key={t.key} href={`/qc-tracker?view=${t.key}`} className={s.teamCard} style={{ borderTopColor: t.tone }}>
                <span className={s.teamTop}>
                  <span className={s.teamIcon} style={{ background: t.soft, boxShadow: `0 0 0 6px var(--background), 0 0 0 7px ${t.soft}` }} aria-hidden>{icon(t.key, t.tone)}</span>
                  <span className={s.teamStep}>STEP {t.step}</span>
                </span>
                <b className={s.teamName}>{t.title}</b>
                <span className={s.teamSub}>{t.sub}</span>
                <span className={s.teamFoot}>
                  <span><b className={s.teamNum} style={{ color: t.tone }}>{t.n}</b><span className={s.teamSub}>{t.l}</span></span>
                  <span className={s.teamGo} style={{ background: t.tone, color: "var(--background)" }} aria-hidden>→</span>
                </span>
                {(t.key === "qc" || t.key === "im") && notReady > 0 && <span className={s.teamAlert}>{notReady} FO{notReady === 1 ? "" : "s"} waiting, rigs not ready</span>}
              </Link>
            ))}
          </div>
        </div>
        <div className={s.reportGrid}>
          {[["records", "Cycle records", "All bookings + Excel"], ["fo", "FO analytics", "Late, no-show, wait"], ["analytics", "Analytics", "By Ops, location, day"]].map(([k, a, b]) => (
            <Link key={k} href={`/qc-tracker?view=${k}`} className={s.reportCard}>
              <span><b>{a}</b><br /><span className={s.teamSub}>{b}</span></span>
              <span className={s.muted} aria-hidden>→</span>
            </Link>
          ))}
        </div>
      </div>
    </main>
  );
}

/* ---------------- Admin: FO analytics and Analytics ---------------- */

const daysAgo = (today: string, n: number) => new Date(Date.parse(`${today}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

function GroupTable({ head, groups, now }: { head: string; groups: [string, QcBooking[]][]; now: number }) {
  return (
    <div className={s.tableWrap}>
      <table className={s.table}>
        <thead><tr><th>{head}</th><th>Bookings</th><th>Rigs</th><th>Issued</th><th>Late FO</th><th>No-show</th><th>Late booking</th><th>Cancelled</th><th>Avg ready</th><th>Avg FO wait</th></tr></thead>
        <tbody>
          {!groups.length && <tr><td colSpan={10} className={s.muted}>No bookings for these filters.</td></tr>}
          {groups.map(([name, list]) => {
            const st = trackerStats(list, now, "seconds");
            return (
              <tr key={name}>
                <td><b>{name}</b></td><td>{st.bookings}</td><td>{st.rigs}</td><td>{st.issued}</td>
                <td>{st.lateFos ? <span className={`${s.chip} ${s.red}`}>{st.lateFos}</span> : 0}</td>
                <td>{st.noShows}</td><td>{st.lateBookings}</td><td>{st.cancelled}</td>
                <td>{minuteSeconds(st.avgPrep)}</td><td>{minuteSeconds(st.avgWait)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const IST_HM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
const IST_DAY_HEAD = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const IST_CLOCK = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
const FO_STATUS = [
  ["", "All"], ["attended", "FOs who reported"], ["absent", "FOs who never reported"], ["reported", "Reported visits"],
  ["repeat", "FOs with multiple visits"], ["punctual", "On time or early"],
  ["grace", `Late by up to ${LATE_FO_GRACE_MIN} min`], ["late", `Late by over ${LATE_FO_GRACE_MIN} min`],
  ["ontime", "On time incl. grace"], ["reason_missing", "Reason missing"],
  ["reason_done", "Reason filled"], ["not", "Not reported"], ["exit", "FO clear out"],
] as const;

function FoAnalyticsView({ rows, hubs, hubName, now, sp, today, canComment, isAdmin }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
  canComment: boolean; isAdmin: boolean;
}) {
  const byIm = imPreparesFor(hubs);
  const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && istDay(Date.parse(value)) === value ? value : "";
  const periods = [
    {id:"today", label:"Today", start:today},
    {id:"week", label:"7 days", start:daysAgo(today,6)},
    {id:"month", label:"This month", start:`${today.slice(0,7)}-01`},
  ];
  const period = periods.find(p => p.id === one(sp.period));
  const first = period?.start || validDate(one(sp.from) || "");
  const last = period ? today : validDate(one(sp.to) || "");
  const from = first || last || today;
  const to = last && last >= from ? last : from;
  const hub = one(sp.hub) || "";
  const q = one(sp.q) || "";
  const ops = one(sp.ops) || "";
  const tFrom = /^[0-9]{2}:[0-9]{2}$/.test(one(sp.tfrom) || "") ? one(sp.tfrom) : "";
  const tTo = /^[0-9]{2}:[0-9]{2}$/.test(one(sp.tto) || "") ? one(sp.tto) : "";
  const status = one(sp.status) || "";
  const activePeriod = period || periods.find(p => p.start === from && to === today);
  // Compare exact timestamps, not rounded minutes. The grace group is not a late violation.
  const result = (b: QcBooking) => {
    if (!b.reported_at) return t(b.report_at) > now ? "due" : "not";
    if (isLateFo(b)) return "late";
    return t(b.reported_at) > t(b.report_at) ? "grace" : "punctual";
  };
  const opsNames = [...new Set(rows.map((b) => b.created_by_name).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  // FOs whose reporting time hasn't come yet are left out.
  const inRange = filterBookings(rows, { from, to, hub, q })
    .filter((b) => !b.cancel_at && result(b) !== "due")
    .filter((b) => !ops || b.created_by_name === ops)
    .filter((b) => {
      const hm = IST_HM.format(new Date(t(b.report_at)));
      return (!tFrom || hm >= tFrom) && (!tTo || hm <= tTo);
    });
  const count = (k: string) => inRange.filter((b) => result(b) === k).length;
  const punctual = count("punctual");
  const grace = count("grace");
  const late = count("late");
  const missed = count("not");
  const reported = punctual + grace + late;
  const attendance = foAttendance(inRange);
  // Late or not reported: these need a reason from Ops.
  const needsReason = (b: QcBooking) => result(b) === "late" || result(b) === "not";
  const noReason = inRange.filter((b) => needsReason(b) && !b.late_comment).length;
  const match = (b: QcBooking) =>
    !status ? true
    : status === "reported" || status === "attended" ? !!b.reported_at
    : status === "absent" ? attendance.neverReported(b)
    : status === "repeat" ? attendance.hasMultipleVisits(b)
    : status === "ontime" ? result(b) === "punctual" || result(b) === "grace"
    : status === "exit" ? !!b.exit_at
    : status === "reason_missing" ? needsReason(b) && !b.late_comment
    : status === "reason_done" ? needsReason(b) && !!b.late_comment
    : result(b) === status;
  const shown = inRange.filter(match).sort((a, b) => t(b.report_at) - t(a.report_at));
  const shownFos = status ? attendance.count(shown) : attendance.total;
  const days = new Map<string, QcBooking[]>();
  for (const b of shown) {
    const d = istDay(t(b.report_at));
    days.set(d, [...(days.get(d) ?? []), b]);
  }
  const yesterday = istDay(now - 86_400_000);
  const filters = {hub, q, ops, tfrom:tFrom, tto:tTo};
  const query = (params:Record<string,string>) => new URLSearchParams(Object.entries(params).filter(([,v]) => v)).toString();
  const range = {from,to,period:period?.id || ""};
  const keepQs = query({...range,...filters,status});
  // A tile is also a quick filter.
  const tile = (n: number, label: string, color: string, st: string, base: number, unit: string) => {
    const qs = query({view:"fo",...range,...filters,status:st});
    const pct = base ? Math.round(n * 10000 / base) / 100 : 0;
    return (
      <Link href={`/qc-tracker?${qs}`} className={`${s.bigStat} ${visits.metric}`} style={{ textDecoration: "none", color: "inherit", outline: status === st && st ? `2px solid ${color}` : undefined }}>
        <b style={{ color }}>{n}</b><span>{label}</span>
        <small><strong style={{color}}>{pct}%</strong> {unit}</small>
      </Link>
    );
  };
  const cols = 7;
  return (
    <>
      <FilterForm key={`${from}:${to}`} className={`${s.card} ${visits.filters}`} aria-label="FO reporting filters">
        <input type="hidden" name="view" value="fo" />
        <nav className={visits.periods} aria-label="Reporting dates (IST)">
          {periods.map(p => <Link key={p.id} aria-current={activePeriod === p ? "true" : undefined}
            href={`/qc-tracker?${query({view:"fo",period:p.id,...filters,status})}`}>{p.label}</Link>)}
        </nav>
        <label className={s.field}>Reporting from (IST)<input type="date" name="from" defaultValue={from} className={s.input} /></label>
        <label className={s.field}>To date (IST)<input type="date" name="to" defaultValue={to} className={s.input} /></label>
        <label className={s.field}>FO name<input name="q" defaultValue={q} placeholder="Type FO name" className={s.input} /></label>
        <label className={s.field}>Ops in-charge
          <select name="ops" defaultValue={ops} className={s.input}>
            <option value="">All</option>
            {opsNames.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className={s.field}>Location
          <select name="hub" defaultValue={hub} className={s.input}>
            <option value="">All</option>
            {hubs.filter((h) => h.active !== "false").map((h) => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
          </select>
        </label>
        <label className={s.field}>Status
          <select name="status" defaultValue={status} className={s.input}>
            {FO_STATUS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <details className={s.disclosure} open={!!(tFrom || tTo)}>
          <summary className={s.small}>Reporting time</summary>
          <div className={s.row}>
            <label className={s.field}>From<input type="time" name="tfrom" defaultValue={tFrom} className={s.input} /></label>
            <label className={s.field}>To<input type="time" name="tto" defaultValue={tTo} className={s.input} /></label>
          </div>
        </details>
        <AutoSubmit />
        <div className={s.row}>
          <button className={s.btn} type="submit">Show</button>
          <Link href="/qc-tracker?view=fo" className={`${s.btn} ${s.ghost}`}>Reset</Link>
        </div>
      </FilterForm>
      <div className={visits.breakdown}>
        {tile(attendance.total, "Total unique FOs", "var(--link-text)", "", attendance.total, "of FOs")}
        {tile(attendance.reported, "FOs reported", "var(--ok-text)", "attended", attendance.total, "of FOs")}
        {tile(attendance.total - attendance.reported, "FOs not reported", "var(--error-text)", "absent", attendance.total, "of FOs")}
      </div>
      {attendance.repeated > 0 && (
        <div className={visits.repeat}>
          <span>{attendance.repeated === 1 ? "1 FO has" : `${attendance.repeated} FOs have`} multiple visits. One check-in is enough to count an FO as reported.</span>
          <Link href={`/qc-tracker?${query({view:"fo",...range,...filters,status:"repeat"})}#fo-visits`}>View repeat visits</Link>
        </div>
      )}
      <div className={visits.breakdown}>
        {tile(inRange.length, "Total visits", "var(--link-text)", "", inRange.length, "of visits")}
        {tile(reported, "Reported (visits)", "var(--ok-text)", "reported", inRange.length, "of visits")}
        {tile(missed, "Not reported (visits)", "var(--error-text)", "not", inRange.length, "of visits")}
      </div>
      <h2>Reported visits · Arrival breakdown ({reported})</h2>
      <div className={visits.breakdown}>
        {tile(punctual, "On time or early", "var(--ok-text)", "punctual", reported, "of reported visits")}
        {tile(grace, `Up to ${LATE_FO_GRACE_MIN} min late · Within grace`, "var(--warn-text)", "grace", reported, "of reported visits")}
        {tile(late, `Over ${LATE_FO_GRACE_MIN} min late`, "var(--error-text)", "late", reported, "of reported visits")}
      </div>
      <div className={visits.outcomes}>
        {tile(noReason, `Reason missing (due ${LATE_COMMENT_DUE.label})`, "var(--error-text)", "reason_missing", late + missed, "of visits requiring a reason")}
        {tile(inRange.filter((b) => b.exit_at).length, "FO clear out", "var(--link-text)", "exit", inRange.length, "of visits")}
      </div>
      <section className={visits.panel} aria-labelledby="fo-visits">
        <header className={visits.header}>
          <h2 id="fo-visits">FO visits</h2>
          <span>{status === "attended" || status === "absent" || status === "repeat"
            ? `${shownFos} unique ${shownFos === 1 ? "FO" : "FOs"} · ${shown.length} ${shown.length === 1 ? "visit" : "visits"}`
            : `${shown.length} ${shown.length === 1 ? "visit" : "visits"} · ${shownFos} unique ${shownFos === 1 ? "FO" : "FOs"}`}</span>
          <span className={visits.zone}>All times in IST</span>
        </header>
        <p className={visits.note}>Ops must add a reason for visits over {LATE_FO_GRACE_MIN} minutes late or not reported by <b>{LATE_COMMENT_DUE.label}</b> on the reporting day. Saved reasons are locked for admin review.</p>
        <div className={visits.scroll} role="region" aria-label="Visits by reporting date" tabIndex={0}>
        <table className={visits.table} aria-labelledby="fo-visits">
          <thead><tr>
            <th scope="col">FO / Business</th><th scope="col">Ops / Location</th>
            <th scope="col">Scheduled</th><th scope="col">Reported</th>
            <th scope="col">Arrival</th><th scope="col">Ticket status</th><th scope="col">Reason</th>
          </tr></thead>
            {!shown.length && <tbody><tr><td colSpan={cols} className={visits.empty}>No FOs for these filters.</td></tr></tbody>}
            {[...days].map(([d, list]) => (
              <tbody key={d}>
                <tr className={visits.day}>
                  <th scope="rowgroup" colSpan={cols}>
                    <div>
                      <time dateTime={d}>{d === today ? "Today · " : d === yesterday ? "Yesterday · " : ""}{IST_DAY_HEAD.format(new Date(t(list[0].report_at)))}</time>
                      <span>{list.length} {list.length === 1 ? "visit" : "visits"}</span>
                    </div>
                  </th>
                </tr>
                {list.map((b) => {
                  const r = result(b);
                  const delay = b.reported_at ? minutesBetween(b.report_at, b.reported_at) : 0;
                  const business = businessOf(b);
                  return (
                    <tr key={b.booking_id} className={visits.visit}>
                      <th scope="row" className={visits.person}>{b.fo_name}{business && <small>{business}</small>}</th>
                      <td className={visits.ops}><span className={visits.mobileLabel}>Ops in-charge</span>{b.created_by_name || "—"}<small>{hubName.get(b.hub) ?? b.hub}</small></td>
                      <td className={visits.scheduled}><span className={visits.mobileLabel}>Scheduled</span>{IST_CLOCK.format(new Date(t(b.report_at)))}</td>
                      <td className={visits.actual}><span className={visits.mobileLabel}>Reported</span>{b.reported_at ? IST_CLOCK.format(new Date(t(b.reported_at))) : "—"}</td>
                      <td className={visits.arrival}>
                        {r === "punctual" && <span className={s.green}>On time</span>}
                        {r === "grace" && <span className={s.amber}>{minuteSeconds(delay)} late · Within grace</span>}
                        {r === "late" && <span className={s.amber}>{minuteSeconds(delay)} late</span>}
                        {r === "not" && <span className={b.leave_at ? s.grey : s.red}>{b.leave_at ? "On leave" : "Not reported"}</span>}
                      </td>
                      <td className={visits.status}><Chip b={b} now={now} byIm={byIm(b)} /></td>
                      <td className={visits.reason} data-required={needsReason(b)}>
                        {!needsReason(b) ? <span className={s.muted}>—</span> : b.late_comment ? (
                          <>
                            <span className={visits.mobileLabel}>Reason</span>
                            {b.late_comment}
                            {isAdmin && (
                              <span className={`${s.muted} ${s.small}`} style={{ display: "block" }}>
                                {b.late_comment_by} · {time(b.late_comment_at)}{lateCommentState(b) === "after" ? ` · after ${LATE_COMMENT_DUE.label}` : ""}
                              </span>
                            )}
                          </>
                        ) : canComment ? (
                          <details className={visits.editor} name="fo-visit-reason">
                            <summary><span>Add reason</span><span>Close</span></summary>
                            <form action={saveLateComment}>
                              <input type="hidden" name="id" value={b.booking_id} />
                              <input type="hidden" name="keep" value={keepQs} />
                              <label>{r === "late" ? "Why was the FO late?" : "Why didn’t the FO report?"}
                                <textarea name="comment" required minLength={3} maxLength={500} rows={3} className={s.input} />
                              </label>
                              <ConfirmButton className={`${s.btn} ${s.sm}`} message="Save this reason? It can't be changed after saving.">Save reason</ConfirmButton>
                            </form>
                          </details>
                        ) : <span className={`${s.chip} ${now > lateCommentDue(b) ? s.red : s.amber}`}>Reason missing</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
        </table>
        </div>
      </section>
    </>
  );
}

function AnalyticsView({ rows, hubs, hubName, now, sp, today }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
}) {
  const from = one(sp.from) || today;
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const ops = one(sp.ops) || "";
  const fo = (one(sp.fo) || "").trim();
  const team = analyticsTeams.includes(one(sp.team) || "") ? one(sp.team) || "" : "";
  if (!validAnalyticsFilters({from,to,hub,ops,fo})) return <p role="alert" className={s.alert}>
    Check the reporting dates and filters. <Link href="/qc-tracker?view=analytics">Reset filters</Link>
  </p>;
  const period = selectedPeriod(from,to,today,one(sp.period));
  const filters = {from,to,hub,ops,fo,period};
  const {shown,live,lateRows,beyond,flagged,equipmentRows} = analyticsData(rows,filters,now);
  const overview = ticketOverview(rows,shown,hubs,filters,now);
  const opsNames = [...new Set([...rows.map(b => b.created_by_name),ops].filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const locations = hubs.filter(h => h.active !== "false" || h.hub_id === hub).map(({hub_id,name})=>({hub_id,name}));
  if (hub && !hubName.has(hub)) locations.push({hub_id:hub,name:hub});
  const download = '/api/qc-tracker/analytics?' + new URLSearchParams({...filters,team});

  return (
    <>
      <AnalyticsFilters key={download} filters={filters} team={team} today={today} opsNames={opsNames} hubs={locations}>
        <DownloadExcel key={download} href={download} label="Download Excel"
          style={{padding:"8px 10px", border:"1px solid var(--btn-bg)", borderRadius:8}} />
      </AnalyticsFilters>
      <TicketSummary key={'summary'+download} overview={overview} />

      <CycleTimes data={cycleTimes(live)} />

      <h2 className={s.secHead}>Late FOs and the Ops in-charge responsible</h2>
      <p className={`${s.muted} ${s.small}`}>{lateRows.length} late records, {beyond} beyond the {LATE_FO_GRACE_MIN}-min grace time · {lateRows.filter(({ b }) => !b.late_comment).length} without a late reason (filled on FO analytics)</p>
      <div className={`${s.tableWrap} ${s.scrollBox}`}>
        <table className={`${s.table} ${s.recTable}`}>
          <thead><tr><th>Date</th><th>Business</th><th>FO</th><th>Phone</th><th>Ops in-charge</th><th>FO reporting time</th><th>Reported</th><th>Delay</th><th>Late reason</th></tr></thead>
          <tbody>
            {!lateRows.length && <tr><td colSpan={9} className={s.muted}>No late FOs for these filters.</td></tr>}
            {lateRows.slice(0, 300).map(({ b, delay }) => (
              <tr key={b.booking_id}>
                <td>{istDay(t(b.report_at))}</td>
                <td>{businessOf(b) || "—"}</td>
                <td><b>{b.fo_name}</b></td>
                <td>{b.fo_phone || "—"}</td>
                <td>{b.created_by_name || "—"}</td>
                <td>{IST_CLOCK.format(new Date(t(b.report_at)))}</td>
                <td>{time(b.reported_at)}</td>
                <td><span className={`${s.chip} ${isLateFo(b) ? s.red : s.amber}`}>{minuteSeconds(delay)}</span></td>
                <td>{b.late_comment || <span className={s.muted}>Not filled</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className={s.secHead}>Flagged FOs: repeat lateness (last 7 days)</h2>
      {!flagged.length && <p className={s.muted}>No FO was late {REPEAT_LATE_MIN} or more times in the last 7 days.</p>}
      <FlaggedOfficers key={JSON.stringify([fo, ops, hub, team, from, to])} rows={flagged} />

      <AnalyticsMore equipmentRows={equipmentRows} live={live} team={team} keep={{ view: "analytics", ...filters }} />

      <details className={s.disclosure}>
        <summary>Totals by Ops person, location and day</summary>
        <h2>By Ops person</h2>
        <GroupTable head="Ops person" groups={groupBy(shown, (b) => b.created_by_name)} now={now} />
        <h2>By location</h2>
        <GroupTable head="Location" groups={groupBy(shown, (b) => hubName.get(b.hub) ?? b.hub)} now={now} />
        <h2>By reporting day</h2>
        <GroupTable head="Day" groups={groupBy(shown, (b) => istDay(t(b.report_at))).sort((a, c) => c[0].localeCompare(a[0]))} now={now} />
      </details>
    </>
  );
}

/* ---------------- Ops ---------------- */

type HubRow = { hub_id: string; name: string; active: string; city?: string };
type PersonRow = { hub: string; linked_user: string; person_id: string; name: string; role: string; active: string; mobile?: string };

function BookingFields({ locations, fos, b }: { locations: Location[]; fos: BookingFo[]; b?: QcBooking }) {
  return (
    <div className={s.grid}>
      <BookingOfficer fos={fos} hubs={locations} initialHub={b?.hub} initialFo={b?.fo_id} />
      <label className={s.field}>Number of rigs
        <input name="rigs" type="number" min={0} max={20} required defaultValue={b?.rigs ?? "1"} />
      </label>
      <DateTimeField name="report_at" label="FO reporting time (HH:mm)" required initial={b ? toLocalInput(b.report_at) : ""} />
      <DateTimeField name="business_at" label="Business start time (HH:mm)" initial={b ? toLocalInput(b.business_at) : ""} />
      <label className={s.field}>Business / location
        <input name="business" maxLength={120} defaultValue={b?.note?.startsWith("Business: ") ? businessOf(b) : ""} placeholder="Business and branch" />
      </label>
      <label className={s.field}>Note
        <input name="note" maxLength={500} defaultValue={b?.note?.startsWith("Business: ") ? b.note.split(" · ").slice(1).join(" · ") : b?.note ?? ""} placeholder="Anything QC or the IM should know" />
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

async function OpsView({ admin, canBook, rows, hubs, people, hubName, now, today, sp, lateCount }: {
  admin: boolean;
  canBook: boolean; rows: QcBooking[]; hubs: HubRow[]; people: PersonRow[]; hubName: Map<string, string>; now: number; today: string; lateCount: number;
  sp: Record<string, string | string[] | undefined>;
}) {
  const weekAgo = now - 7 * 86_400_000;
  // Filters: FO (name or phone), city (by the booking's location), reporting date. A date shows that
  // day's bookings even if older than 7 days.
  const fo = (one(sp.fo) || "").trim().toLowerCase();
  const city = one(sp.city) || "";
  const date = one(sp.date) || "";
  const ops = one(sp.ops) || "";
  const bulk = one(sp.mode) === "bulk";
  const upload = one(sp.mode) === "upload";
  const opsNames = [...new Set(rows.map((b) => b.created_by_name).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const [stock, users] = await Promise.all([qcStock(rows), getStore().list("users")]);
  const owed = rows.filter((b) => isOpen(b) && needsQc(b)).reduce((n, b) => n + Math.max(0, (Number(b.rigs) || 0) - rigList(b).length), 0);
  const free = stock.free.size - owed;
  // Uploaded bookings store the selected IC separately from the login that submitted them.
  const peopleById = new Map(people.map(p => [p.person_id, p.name]));
  const bookers = new Map(users.map(u => [u.email.toLowerCase(), peopleById.get(u.person_id)]));
  const bookedBy = (b: QcBooking) => {
    const login = (b.created_by || "").trim().toLowerCase();
    return bookers.get(login) || icForEmail(login) || login.split("@")[0] || "Not recorded";
  };
  const locations = hubs.filter(h => h.active !== "false").map(h => ({
    id: h.hub_id, name: h.name, city: bookingCityKey(cityOfHub(h)),
  }));
  const hubById = new Map(hubs.map(h => [h.hub_id, h]));
  const fos = canBook ? people.filter(activeFieldPerson)
    .map(p => bookingFo(p, hubById.get(p.hub))).filter(p => p.city)
    .sort((a, b) => a.label.localeCompare(b.label)) : [];
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name).trim()]));
  const byIm = imPreparesFor(hubs);
  const cities = [...new Set(hubs.filter((h) => h.active !== "false").map((h) => (h.city || h.name).trim()).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const todayOnly = date === today && one(sp.booked) === "today";
  const activeOnly = one(sp.booked) === "active";
  const pipeline = rows.filter(activeBooking);
  const mine = (activeOnly ? pipeline : rows)
    .filter(b => !todayOnly || !b.cancel_at)
    .filter((b) => (date ? istDay(t(b.report_at)) === date : activeBooking(b) || t(b.report_at) >= weekAgo))
    .filter((b) => !fo || b.fo_name.toLowerCase().includes(fo) || (b.fo_phone ?? "").includes(fo))
    .filter((b) => !city || cityOf.get(b.hub) === city)
    .filter((b) => !ops || b.created_by_name === ops)
    .sort((a, b) => t(b.report_at) - t(a.report_at));
  const filtered = !!(fo || city || date || ops);
  // Completed tickets (cleared out, FO on leave, or cancelled) go in their own section below the open ones.
  const active = mine.filter(activeBooking);
  const finished = mine.filter(b => !activeBooking(b) && !autoCancelled(b));
  const todays = rows.filter((b) => !b.cancel_at && istDay(t(b.report_at)) === today);
  return (
    <>
      <div className={s.stats}>
        <Link className={s.stat} href="/qc-tracker?view=ops&booked=active#ops-bookings"><b>{pipeline.length}</b><span>Active bookings →</span></Link>
        <Link className={s.stat} href={`/qc-tracker?view=ops&date=${today}&booked=today#ops-bookings`}><b>{todays.length}</b><span>Reporting today →</span></Link>
        <div className={s.stat}><b>{Math.max(0, free)}</b><span>QC-passed / RTD rigs free</span></div>
        <div className={s.stat}><b>{todays.filter((b) => b.late_booking === "yes").length}</b><span>Late bookings today</span></div>
        <div className={s.stat}><b>{lateCount}</b><span>Repeat-late FOs</span></div>
      </div>
      <div className={s.opsStack}>
      {canBook && <div className={s.opsSide}>
      <nav className={s.tabs} aria-label="Booking mode">
        <Link href="/qc-tracker?view=ops" className={`${s.tab} ${!bulk && !upload ? s.tabOn : ""}`}>Single</Link>
        <Link href="/qc-tracker?view=ops&mode=bulk" className={`${s.tab} ${bulk ? s.tabOn : ""}`}>Bulk</Link>
        <Link href="/qc-tracker?view=ops&mode=upload" className={`${s.tab} ${upload ? s.tabOn : ""}`}>Upload sheet</Link>
      </nav>
      {upload ? (
        <UploadSheet hubs={hubs} now={now} fos={fos} />
      ) : bulk ? (
        <BulkBooking fos={fos} hubs={locations} kit={KIT_PER_RIG} action={createBulkBookings} />
      ) : (
      <SingleBooking action={createBooking} fos={fos}>
        <h2 style={{ margin: 0 }}>New booking</h2>
        <BookingFields locations={locations} fos={fos} />
        <p className={`${s.muted} ${s.small}`}>
          Kit counts follow the number of rigs; change any of them if this FO needs a different number. Rigs go to the QC team; the other items go straight to the IM. With 0 rigs the booking skips QC. Bookings made after {BOOKING_DEADLINE_HOUR}:00 the day before the FO reports are marked &ldquo;Late booking&rdquo;. FO not on the list? Add them in Manage people.
        </p>
      </SingleBooking>
      )}
      </div>}
      <div className={s.opsMain} id="ops-bookings">

      <div className={s.row} style={{ justifyContent: "space-between" }}>
        <h2>{activeOnly ? `Active bookings (${active.length})` : date ? `Bookings reporting on ${date.split("-").reverse().join("-")}` : "Bookings (open, and the last 7 days)"}</h2>
        <RefreshButton />
      </div>
      <FilterForm className={s.row}>
        <input type="hidden" name="view" value="ops" />
        {activeOnly && <input type="hidden" name="booked" value="active" />}
        <input name="fo" defaultValue={one(sp.fo) || ""} placeholder="FO name or phone" className={s.input} style={{ flex: "1 1 180px", maxWidth: 240 }} />
        <select name="city" defaultValue={city} className={s.input}>
          <option value="">All cities</option>
          {cities.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select name="ops" defaultValue={ops} className={s.input} aria-label="Ops in-charge">
          <option value="">All Ops people</option>
          {opsNames.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <input type="date" name="date" defaultValue={date} className={s.input} aria-label="Reporting date" />
        <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Show</button>
        <Link href={`/qc-tracker?view=ops&date=${today}`} className={s.small}>Reset (today)</Link>
        {(filtered || activeOnly) && <Link href="/qc-tracker?view=ops#ops-bookings" className={s.small}>Clear</Link>}
      </FilterForm>
      <h2 className={`${s.ticketBand} ${s.ongoing}`}>Ongoing tickets ({active.length})</h2>
      {!active.length && <p className={s.muted}>
        {filtered ? "No active bookings match these filters." : "No active bookings."}
        {pipeline.length > 0 && <> <Link href="/qc-tracker?view=ops&booked=active#ops-bookings">View all active bookings ({pipeline.length})</Link></>}
      </p>}
      {[...active, ...finished].map((b, idx) => {
        const canChange = canBook && isOpen(b) && !b.reported_at;
        return (
          <Fragment key={b.booking_id}>
          {idx === active.length && <h2 className={`${s.ticketBand} ${s.completed}`}>Tickets completed ({finished.length})</h2>}
          <div className={`${s.ticket} ${idx < active.length ? s.ongoing : b.cancel_at || b.leave_at ? s.closedOther : s.completed}`} data-stage={stageOf(b, now)}>
            <div className={s.ticketTop}>
              <div className={s.visitTitle}>
                <strong>{b.fo_name}</strong>
                <span>{b.rigs} rig{b.rigs === "1" ? "" : "s"} · {hubName.get(b.hub) ?? b.hub}</span>
              </div>
              <div className={s.row}>
                {b.late_booking === "yes" && <span className={`${s.chip} ${s.amber}`}>Late booking</span>}
                {b.edit_count !== "0" && b.edit_count && <span className={s.small}>Edited {b.edit_count}×</span>}
                <Chip b={b} now={now} byIm={byIm(b)} />
              </div>
            </div>
            {businessOf(b) && <div className={s.visitSite}>Business: <b>{businessOf(b)}</b>{siteOf(b) && ` · ${siteOf(b)}`}</div>}
            <dl className={s.visitFacts}>
              <div><dt>FO reporting</dt><dd>{time(b.report_at)}</dd></div>
              <div><dt>Business start</dt><dd>{time(b.business_at)}</dd></div>
              <div><dt>Ops in-charge</dt><dd>{b.created_by_name || "—"}</dd></div>
              <div><dt>Booked by</dt><dd>{bookedBy(b)} · {time(b.created_at)}</dd></div>
            </dl>
            <Steps b={b} byIm={byIm(b)} />
            <ReturnHistory ticket={b.booking_id} returnedAt={`${b.returned_at}:${b.release_log?.length ?? 0}`} />
            {rigList(b).length > 0 && <p className={`${s.muted} ${s.small}`}>Rigs: {rigList(b).join(", ")}</p>}
            {canBook && b.cancel_reason && <p className={`${s.muted} ${s.small}`}>Cancelled by {b.cancel_by}: {b.cancel_reason}</p>}
            {canBook && b.edit_reason && !b.cancel_at && <p className={`${s.muted} ${s.small}`}>Last change: {b.edit_reason}</p>}
            {admin && <AdminCancel b={b} from="ops" />}
            {canChange && (
              <div className={s.row} style={{ alignItems: "flex-start" }}>
                {(admin || !preparationStarted(b)) && <details className={s.disclosure}>
                  <summary>Edit</summary>
                  <form action={editBooking} className={s.card} style={{ marginTop: 8 }}>
                    <input type="hidden" name="id" value={b.booking_id} />
                    <BookingFields locations={locations} fos={fos} b={b} />
                    <label className={s.field}>Reason for the edit (only needed if you change something)
                      <input name="reason" maxLength={300} />
                    </label>
                    <div className={s.row}>
                      {b.rig_ids || (b.ready_at && needsQc(b)) ? (
                        <ConfirmButton
                          className={`${s.btn} ${s.sm}`}
                          rigsFrom={Number(b.rigs) || 0}
                          message="Changing the number of rigs clears the rig IDs QC set aside and the Ready mark. QC will have to prepare this booking again. Continue?"
                        >
                          Save edit
                        </ConfirmButton>
                      ) : (
                        <button className={`${s.btn} ${s.sm}`}>Save edit</button>
                      )}
                    </div>
                  </form>
                </details>}
                {!admin && <details className={s.disclosure}>
                  <summary style={{ color: "var(--error-text)" }}>Cancel booking</summary>
                  <form action={cancelBooking} className={s.row} style={{ marginTop: 8 }}>
                    <input type="hidden" name="id" value={b.booking_id} />
                    <CancelFields />
                    <button className={`${s.btn} ${s.danger} ${s.sm}`}>Cancel booking</button>
                  </form>
                </details>}
              </div>
            )}
          </div>
          </Fragment>
        );
      })}
      </div>
      </div>
    </>
  );
}

/* ---------------- QC ---------------- */

/** One inventory snapshot for the free count, rig lists and city breakdown. */
async function qcStock(all: QcBooking[]) {
  const store = getStore();
  const [rows, checks] = await Promise.all([store.forTypes(["rig"]).list("items"), store.list("qc_checks")]);
  // Match the inventory dashboard: a repeated item row must not inflate any count or list.
  const seen = new Set<string>();
  const items = rows.filter(i => {
    if (i.item_type !== "rig" || seen.has(i.item_id)) return false;
    seen.add(i.item_id);
    return true;
  });
  const qcOf = latestQcMap(checks);
  const aside = new Set(all.flatMap(reservations));
  const available = { pass: [] as string[], repaired: [] as string[] };
  const pending = { pass: [] as string[], repaired: [] as string[] };
  const reservedPending: string[] = [];
  for (const i of items) {
    const qc = qcOf.get(i.item_id);
    if (qc !== "pass" && qc !== "repaired") continue;
    if (aside.has(i.item_id)) {
      if (i.status === "pending") reservedPending.push(i.item_id);
      continue;
    }
    if (i.status === "in_stock") available[qc].push(i.item_id);
    if (i.status === "pending") pending[qc].push(i.item_id);
  }
  const free = new Set([...available.pass, ...available.repaired]);
  return { items, qcOf, free, available, pending, reservedPending };
}

function rigCityCounts({ items, qcOf, free }: Awaited<ReturnType<typeof qcStock>>, hubs: HubRow[]) {
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name).trim()]));
  const empty = () => ({ stock: 0, rtd: 0, qc: 0, incomingPass: 0, incomingRtd: 0, free: 0 });
  const total = empty();
  const m = new Map<string, typeof total>();
  for (const i of items) {
    // The dashboard splits received RTD from RTD still on its way to the IM.
    const state = rigState(i.status, qcOf.get(i.item_id));
    const bucket = i.status === "in_stock" ? (state === "rtd" ? "rtd" : "stock")
      : i.status === "with_qc" && state === "qc_pending" ? "qc"
      : state === "qc_pass" ? "incomingPass"
      : state === "rtd" ? "incomingRtd" : null;
    if (!bucket) continue;
    const city = cityOf.get(i.current_hub) || i.current_hub || "—";
    const c = m.get(city) ?? empty();
    c[bucket]++;
    total[bucket]++;
    if (free.has(i.item_id)) {
      c.free++;
      total.free++;
    }
    m.set(city, c);
  }
  const sum = (c: typeof total) => c.stock + c.rtd + c.qc + c.incomingPass + c.incomingRtd;
  const cities = [...m].sort((a, c) => sum(c[1]) - sum(a[1]) || a[0].localeCompare(c[0]));
  return { cities, total };
}

function ChangeAllocation({ b, from }: { b: QcBooking; from: "qc" | "im" }) {
  if (!isOpen(b) || !needsQc(b) || !b.ready_at || b.issue_batch) return null;
  if (b.handover_owner) return <span className={s.small}>Release handover before changing the allocation.</span>;
  return (
    <details className={s.disclosure}>
      <summary>Change rig allocation</summary>
      <form data-ticket-action="prepareBooking" action={prepareBooking} className={s.tkForm} key={`${b.fo_id}:${b.ready_at}:${b.rig_ids}`}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="from" value={from} />
        <input type="hidden" name="replace" value="1" />
        <input type="hidden" name="previous" value={b.rig_ids} />
        <input type="hidden" name="readyAt" value={b.ready_at} />
        <input type="hidden" name="foId" value={b.fo_id} />
        <span className={s.small}>Confirm all {b.rigs} rigs for {b.fo_name}. This updates the ticket only, not the inventory.</span>
        {Array.from({length: Number(b.rigs)}, (_,i) => <IcNumber key={i} id={rigList(b)[i] ?? ""} number={i+1} />)}
        <input name="reason" required maxLength={300} className={s.tkInput} placeholder="Reason for change" aria-label="Reason for changing rigs" />
        <OnceButton className={s.tkBtn} confirm={`Replace the rig allocation for ${b.fo_name}?`}>Save allocation for {b.fo_name}</OnceButton>
      </form>
    </details>
  );
}

function TicketInfo({ b }: { b: QcBooking }) {
  const kit = kitCounts(b).map((count, i) => count ? `${KIT_PER_RIG[i].name} × ${count}` : "").filter(Boolean).join(", ");
  const moved = b.edit_reason?.startsWith("Reassigned ");
  return <>
        <span className={s.tkLine}><b>Kit:</b> {kit || "No kit items"}</span>
        {moved && <span className={s.tkLine}>{b.edit_reason} · {time(b.edit_at)}</span>}
        {b.fo_phone && <span className={s.tkLine}>FO phone: {b.fo_phone}</span>}
        <span className={s.tkLine}>
          Created {time(b.created_at)}{b.prep_at ? ` · Started preparing ${time(b.prep_at)}` : ""}{b.ready_at ? ` · Ready ${time(b.ready_at)}` : ""}{b.issued_at ? ` · Issued ${time(b.issued_at)}` : ""}{b.confirmed_at ? ` · Handover ${time(b.confirmed_at)}` : ""}
        </span>
        {b.note && <span className={s.tkLine}>Note: {bookingNoteText(b.note)}</span>}
        <StepLog b={b} />
        <ReturnHistory ticket={b.booking_id} returnedAt={`${b.returned_at}:${b.release_log?.length ?? 0}`} />
  </>;
}

function PrepareRigs({ b, team, children }: { b: QcBooking; team: "qc" | "im"; children?: React.ReactNode }) {
  const have = rigList(b);
  const reassign = !!b.returned_at && isOpen(b) && !b.issue_batch;
  if (team === "qc") return (
    <PrepDialog quick reassign={reassign} replacement={!!replacementNeeded(b)} id={b.booking_id} name={b.fo_name} prepared={!!b.prep_at}>
      <form key={b.prep_at || "start"} data-ticket-action={b.prep_at ? "prepareBooking" : "startPrep"}
        action={b.prep_at ? prepareBooking : startPrep} className={s.tkForm}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="from" value="qc" />
        <input type="hidden" name="qcVersion" value={allocationVersion(b)} />
        <strong>{b.fo_name} · {b.rigs} {Number(b.rigs) === 1 ? "rig" : "rigs"}</strong>
        {reassign && <span className={s.small}>All issued rigs were returned. Enter the replacement IC numbers for this ticket. Update marks them ready for IM handover.</span>}
        {!b.prep_at ? <span className={s.small}>Start the preparation timer, then enter the IC numbers when the rigs are ready.</span> : <>
          <input type="hidden" name="ready" value="1" />
          <span className={s.small}>Started by {b.prep_by || "—"} · {time(b.prep_at)}</span>
          {Array.from({ length: Number(b.rigs) }, (_, i) => (
            <div key={`${i}:${have[i] ?? ""}`} className={s.icEntry}>
              <strong>IC number {i + 1}</strong>
              <IcNumber id={have[i] ?? ""} number={i + 1} required />
            </div>
          ))}
        </>}
        <QcPrepButtons started={!!b.prep_at} reassign={reassign} />
      </form>
    </PrepDialog>
  );
  return <>
    {!b.prep_at && <form data-ticket-action="startPrep" action={startPrep}>
      <input type="hidden" name="id" value={b.booking_id} />
      <input type="hidden" name="from" value={team} />
      <button className={s.tkBtn} aria-haspopup="dialog">Prepare rigs</button>
    </form>}
    <PrepDialog replacement={!!replacementNeeded(b)} id={b.booking_id} name={b.fo_name} prepared={!!b.prep_at}>
      {children}
      <TicketInfo b={b} />
      {b.prep_at && <form data-ticket-action="prepareBooking" action={prepareBooking} className={s.tkForm}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="from" value={team} />
        {Array.from({ length: Number(b.rigs) }, (_, i) => (
          <input key={`${i}:${b.rig_ids}`} name="rig" defaultValue={have[i] ?? ""} placeholder="IC-123" autoComplete="off" className={s.tkInput} aria-label={`Rig ${i + 1} ID`} />
        ))}
        <button className={s.tkBtn} name="ready" value="0">Update IC</button>
        <button className={s.tkBtn} name="ready" value="1">Mark ready</button>
      </form>}
    </PrepDialog>
  </>;
}

function TicketDetails({ b, team, hub, prepares = true, children }: {
  b: QcBooking; team: "qc" | "im"; hub: string; prepares?: boolean; children: React.ReactNode;
}) {
  const rigs = rigList(b);
  const slots = allocationSlots(b);
  const showSlots = slots.some(s => s.returned);
  const locked = showSlots && !!b.handover_owner;
  const reassign = canReassign(b);
  const allowReturn = b.issued_at ? canReturnIssued(b) : prepares && isOpen(b) && !b.issue_batch && !(team === "qc" && b.returned_at);
  const version = b.issued_at ? returnVersion(b) : allocationVersion(b);
  return (
    <>
    {replacementNeeded(b) && <span className={s.alert}>Replacement needed · {rigs.length}/{b.rigs} rigs reserved</span>}
    {locked && <span className={s.small}>Replacement handover in progress.</span>}
    {showSlots || (rigs.length && (reassign || allowReturn)) ? <RigActions key={version} rigs={rigs} team={team} booking={b.booking_id}
      slots={showSlots ? slots.map(({id,returned,next,team}) => ({id,returned,next,team})) : undefined}
      swapVersion={showSlots && !locked && prepares && (!b.ready_at || b.issued_at) ? swapVersion(b) : undefined}
      batch={b.issue_batch || ""} version={version} reassign={reassign && !showSlots} allowReturn={allowReturn && !locked && !!rigs.length} fo={b.fo_name} hub={hub} />
      : <span className={s.tkLine}>IC numbers: <b>{rigs.join(", ") || (needsQc(b) ? "not set aside yet" : "No rigs")}</b></span>}
    <details className={s.ticketDetails}>
      <summary>Kit, details &amp; actions</summary>
      <div className={s.ticketBody} id={`replacement-${b.booking_id}`} tabIndex={-1}>
        <TicketInfo b={b} />
        {children}
      </div>
    </details>
    </>
  );
}

const qcDay = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
});
const hourLabel = (hour: number) => `${hour % 12 || 12} ${hour % 24 < 12 ? "AM" : "PM"}`;
const QC_SLOT_HOURS = 2;

function qcReportingSlot(ms: number) {
  if (!Number.isFinite(ms)) return "unknown";
  const local = istTimestamp(new Date(ms));
  const hour = Number(local.slice(11, 13));
  const start = hour - hour % QC_SLOT_HOURS;
  return local.slice(0, 11) + String(start).padStart(2, "0");
}

// Keep cards as keyed siblings so moving into the reported group doesn't reset an open form.
function qcCards(rows: QcBooking[], renderCard: (b: QcBooking, index: number) => React.ReactElement, newestDayFirst = false) {
  const groups = new Map<string, QcBooking[]>();
  for (const b of rows) {
    const key = isOpen(b) && b.reported_at ? "reported" : qcReportingSlot(t(b.report_at));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(b);
  }
  const sections = Array.from(groups);
  if (newestDayFirst) {
    // IST keys are YYYY-MM-DDTHH. Keep the priority queue first and hours ascending.
    sections.sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === "reported" || b === "unknown") return -1;
      if (b === "reported" || a === "unknown") return 1;
      return b.slice(0, 10).localeCompare(a.slice(0, 10)) || a.localeCompare(b);
    });
  }
  let index = 0;
  return sections.flatMap(([key, tickets]) => {
    const hour = Number(key.slice(-2));
    const label = key === "reported" ? "FOs already reported · longest wait first"
      : key === "unknown" ? "Reporting time unavailable"
      : `${qcDay.format(t(tickets[0].report_at))} · ${hourLabel(hour)}–${hourLabel(hour + QC_SLOT_HOURS)} IST`;
    return [
      <h3 className={s.hourHeading} key={`hour:${key}`}>{label} ({tickets.length})</h3>,
      ...tickets.map(b => renderCard(b, index++)),
    ];
  });
}

async function QcView({ admin, all, hubs, hubName, now, today, sp, byReport }: {
  admin: boolean;
  all: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; today: string;
  sp: Record<string, string | string[] | undefined>; byReport: (a: QcBooking, b: QcBooking) => number;
}) {
  const stock = await qcStock(all);
  const { cities, total } = rigCityCounts(stock, hubs);
  const free = total.free;
  const waiting = total.incomingPass + total.incomingRtd;
  const rigGroups = (groups: typeof stock.available) =>
    (["pass", "repaired"] as const).map(key => {
      const ids = groups[key].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return <p key={key} className={s.small} style={{ marginTop: 6 }}>
        <b>{key === "pass" ? "QC passed" : "RTD (repaired)"} ({ids.length})</b>
        <br />
        <span className={s.muted}>{ids.length ? ids.join(", ") : "None right now."}</span>
      </p>;
    });
  const cityCells = (n: typeof total) => <>
    <td>{n.stock}</td><td>{n.rtd}</td><td><b>{n.stock + n.rtd}</b></td><td>{n.qc}</td>
    <td>{n.incomingPass}</td><td>{n.incomingRtd}</td><td>{n.free}</td>
  </>;

  // Filters: IC number, FO name or phone, booking city, reporting date from / to.
  const q = (one(sp.q) || "").trim().toLowerCase();
  const city = one(sp.city) || "";
  // A fresh QC tab follows the IST day. An explicitly cleared date field
  // still means an open end of the range, including when viewing all dates.
  const defaultDay = sp.from === undefined && sp.to === undefined;
  const from = defaultDay ? today : one(sp.from);
  const to = defaultDay ? today : one(sp.to);
  const filtered = !!(q || city || from || to);
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name).trim()]));
  const cityNames = [...new Set(hubs.filter((h) => h.active !== "false").map((h) => (h.city || h.name).trim()).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const byIm = imPreparesFor(hubs);
  const priority = all.filter(b => awaitingRigs(b) && !byIm(b)).sort(preparationOrder);
  const clearForPriority = q || city || priority.some(b => {
    const day = istDay(t(b.report_at));
    return (from && day < from) || (to && day > to);
  });
  const base = all
    .filter((b) => needsQc(b) && !b.cancel_at && !byIm(b))
    .filter((b) => !q || b.fo_name.toLowerCase().includes(q) || (b.fo_phone ?? "").includes(q) || (b.rig_ids ?? "").toLowerCase().includes(q)
      || allocationSlots(b).some(s => s.id.toLowerCase().includes(q) || s.next?.toLowerCase().includes(q)))
    .filter((b) => !city || cityOf.get(b.hub) === city)
    .filter((b) => (!from || istDay(t(b.report_at)) >= from) && (!to || istDay(t(b.report_at)) <= to));
  // Count missing positions, not bookings. Older ongoing checkouts may be outside today's queue.
  const reassignments = all.filter(b => activeBooking(b) && needsQc(b) && !byIm(b)).flatMap(b =>
    allocationSlots(b).flatMap(slot => slot.returned && !slot.next ? [{b,slot,returned:slot.returned}] : []));
  const legacyIds = reassignments.filter(({slot}) => !slot.team).map(({returned}) => returned);
  const legacyTeams = new Map(legacyIds.length ? (await getStore().getEventsByIds(legacyIds))
    .filter(e => e.action === "receive" && ["in_stock","with_qc"].includes(e.status_after))
    .map(e => [e.event_id,e.status_after === "in_stock" ? "IM" : "QC"]) : []);
  const visible = new Set(base);
  // Still to prepare: open, not ready. FO-waiting ones first, then soonest reporting.
  const toPrepare = base
    .filter((b) => isOpen(b) && !b.ready_at && !b.hand_at)
    .sort(preparationOrder);
  // Issued tickets are still ongoing until FO clear out, even after the reporting day.
  const yesterday = istDay(now - 86_400_000);
  const prepared = base
    .filter((b) => b.ready_at && (filtered || activeBooking(b) || istDay(t(b.report_at)) >= yesterday))
    .sort(byReport);
  const ongoing = prepared.filter(activeBooking);
  const completed = prepared.filter(b => b.exit_at && !b.leave_at);
  const onLeave = prepared.filter(b => b.leave_at);
  const sections = [
    { id: "qc-ongoing", title: "Ongoing", tone: s.ongoing, tickets: ongoing },
    { id: "qc-completed", title: "Completed", tone: s.completed, tickets: completed },
    ...(onLeave.length ? [{ id: "qc-leave", title: "On leave", tone: s.closedOther, tickets: onLeave }] : []),
  ];
  const preparing = toPrepare.filter(b => b.prep_at).length;
  const started = preparing + prepared.filter(b => b.prep_at).length;
  const neededToday = toPrepare
    .filter((b) => istDay(t(b.report_at)) <= today)
    .reduce((n, b) => n + (Number(b.rigs) || 0) - reservations(b).length, 0);

  const pullCount = prepared.filter(b => canReturnIssued(b) || (isOpen(b) && !b.issue_batch && !b.returned_at && rigList(b).length > 0)).length;
  const qcCard = (b: QcBooking) => {
    const tone = activeBooking(b) ? s.ongoing : b.exit_at && !b.cancel_at && !b.leave_at ? s.completed : s.closedOther;
    return `${s.tk} ${s.qcCard} ${tone} ${isOpen(b) && b.reported_at ? s.priorityTicket : ""}`;
  };
  const head = (b: QcBooking, idx: number) => {
    const n = Number(b.rigs) || 0;
    const due = (t(b.report_at) - now) / 60_000;
    return (
      <>
        <div className={s.tkHead}>
          <b>#{idx + 1} {b.fo_name}</b>
          <span className={`${s.chip} ${s.qcStatus}`}>
            {b.cancel_at ? "Cancelled" : b.leave_at ? "On leave" : b.exit_at ? "Completed" : "Ongoing"}
          </span>
          {!b.reported_at && !b.ready_at && due > 0 && due < 24 * 60 && <span className={`${s.chip} ${s.amber}`}>In {minuteSeconds(Math.ceil(due * 60) / 60)}</span>}
        </div>
        {businessOf(b) && <span className={s.tkLine}>Business: <b>{businessOf(b)}</b></span>}
        <span className={s.tkLine}>Ops: {b.created_by_name || "—"} · Rigs: <b>{n}</b> · Reporting: <b>{time(b.report_at)}</b></span>
        <span className={s.tkLine}>Location: {hubName.get(b.hub) ?? b.hub}</span>
        {b.prep_at && <div className={s.prepTiming}>
          <span>Started preparing: <b>{b.prep_by || "—"}</b> · {prepTime(b.prep_at)}</span>
          {b.ready_at && <>
            <span>Marked ready: <b>{b.ready_by || "—"}</b> · {prepTime(b.ready_at)}</span>
            <span>Preparation time: <b>{t(b.ready_at) > t(b.prep_at) ? minuteSeconds(minutesBetween(b.prep_at, b.ready_at)) : "Not timed"}</b></span>
          </>}
        </div>}
        {b.releasedAfterQc && <p className={s.alert}>QC changed for {b.releasedAfterQc}. Confirm the new rig list and mark ready again.</p>}
      </>
    );
  };
  return (
    <>
      {reassignments.length > 0 && <section className={s.reassignNotice} aria-label="Rig reassignments">
        <h2>Reassignment needed ({reassignments.length})</h2>
        {reassignments.map(({b,slot,returned}) => {
          const day = istDay(t(b.report_at));
          const target = `pullback-${b.booking_id}-${returned}`;
          const href = visible.has(b) ? "" : `/qc-tracker?view=qc&from=${day}&to=${day}`;
          const team = slot.team || legacyTeams.get(returned);
          return <div key={target}>
            <span><strong>{slot.id} · {b.fo_name}</strong> · Pulled back{team && ` by ${team}`}
              <small>Ticket {b.booking_id} · {hubName.get(b.hub) ?? b.hub} · {time(b.report_at)}</small>
            </span>
            <a href={`${href}#${encodeURIComponent(target)}`}>View rig</a>
          </div>;
        })}
      </section>}
      {priority.length > 0 && (
        <div role="alert" className={`${s.alert} ${s.priorityNotice}`}>
          <div>
            <strong>FO reported — make rigs ready</strong>
            <div>First priority: {priority[0].fo_name} · {priority[0].rigs} rig{Number(priority[0].rigs) === 1 ? "" : "s"} · Reported {time(priority[0].reported_at)}</div>
          </div>
          <Link href={clearForPriority ? "/qc-tracker?view=qc&from=&to=#prepare" : "#prepare"}>
            {clearForPriority ? "Clear filters and view" : "View"} priority queue ({priority.length})
          </Link>
        </div>
      )}
      <div className={s.stats}>
        <div className={s.stat}><b>{total.stock}</b><span>Rigs in stock · excl. RTD</span></div>
        <div className={s.stat}><b>{total.rtd}</b><span>RTD in stock</span></div>
        <div className={s.stat}><b>{total.stock + total.rtd}</b><span>Total in stock · {free} available</span></div>
        <div className={s.stat}><b>{total.qc}</b><span>With QC · awaiting result</span></div>
        <div className={s.stat}><b>{waiting}</b><span>Pending IM receipt<br />{total.incomingPass} passed · {total.incomingRtd} RTD</span></div>
        <div className={s.stat}><b>{neededToday}</b><span>Rigs still to prepare for today</span></div>
      </div>
      <details className={s.disclosure}>
        <summary>Rigs by city ({cities.length} {cities.length === 1 ? "city" : "cities"})</summary>
        <div className={s.tableWrap} style={{ marginTop: 8 }}>
          <table className={s.table}>
            <thead><tr><th>City</th><th>Stock excl. RTD</th><th>RTD in stock</th><th>Total in stock</th><th>With QC</th><th>Incoming pass</th><th>Incoming RTD</th><th>Available</th></tr></thead>
            <tbody>
              {!cities.length && <tr><td colSpan={8} className={s.muted}>No rigs in stock, awaiting QC results or pending IM receipt.</td></tr>}
              {cities.map(([c, n]) => (
                <tr key={c}><td><b>{c}</b></td>{cityCells(n)}</tr>
              ))}
              {cities.length > 1 && <tr><td><b>Total</b></td>{cityCells(total)}</tr>}
            </tbody>
          </table>
        </div>
      </details>
      <details className={s.disclosure}>
        <summary>Show available rigs ({free})</summary>
        <p className={`${s.muted} ${s.small}`}>All cities · Only unreserved, in-stock rigs with a QC pass or RTD result.</p>
        {rigGroups(stock.available)}
      </details>
      <details className={s.disclosure}>
        <summary>Pending receipt ({waiting}) · not counted as available</summary>
        <p className={`${s.muted} ${s.small}`}>Unreserved ({waiting - stock.reservedPending.length}) · Awaiting physical receipt by IM.</p>
        {rigGroups(stock.pending)}
        {!!stock.reservedPending.length && <p className={s.small}><b>Already reserved ({stock.reservedPending.length})</b><br />{stock.reservedPending.join(", ")}</p>}
      </details>

      <FilterForm key={`${from}:${to}`} className={s.row}>
        <input type="hidden" name="view" value="qc" />
        <input name="q" defaultValue={one(sp.q) || ""} placeholder="IC number, FO name or phone" aria-label="IC number, FO name or phone number" className={s.input} style={{ flex: "1 1 260px", minWidth: 0, maxWidth: 300 }} />
        <select name="city" defaultValue={city} className={s.input} aria-label="City">
          <option value="">All cities</option>
          {cityNames.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <label className={s.small}>From <input type="date" name="from" defaultValue={from} className={s.input} aria-label="Reporting from" /></label>
        <label className={s.small}>To <input type="date" name="to" defaultValue={to} className={s.input} aria-label="Reporting to" /></label>
        <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Show</button>
        {(q || city || !defaultDay) && <Link href="/qc-tracker?view=qc" className={s.small}>Reset to today</Link>}
        <RefreshButton manualOnly />
      </FilterForm>

      <div className={s.prepMetrics} aria-label="QC preparation metrics for tickets shown">
        <div className={s.stat}><b>{started}</b><span>Started preparing · {preparing} in progress</span></div>
        <div className={s.stat}><b>{prepared.length}</b><span>Marked ready</span></div>
      </div>
      <h2 id="prepare" className={`${s.ticketBand} ${s.queueHeading} ${s.ongoing}`}>To prepare, reported FOs first ({toPrepare.length})</h2>
      <p className={`${s.muted} ${s.small}`}>Only Bangalore bookings come to QC. Bookings for other cities are prepared by the IM.</p>
      {!toPrepare.length && <p className={s.muted}>{filtered ? "Nothing to prepare for these filters." : "Nothing to prepare."}</p>}
      <div className={s.cardGrid}>
      {qcCards(toPrepare, (b, idx) => {
        const individual = needsReassignment(b);
        const reassign = individual || (!!b.returned_at && !b.issue_batch);
        const preparation = <PrepareRigs b={b} team="qc" />;
        return (
          <div key={b.booking_id} className={qcCard(b)}>
            {b.reported_at && <p className={s.alert}>FO reported — make rigs ready · {time(b.reported_at)}</p>}
            {head(b, idx)}
            {individual && <div id={`reassign-${b.booking_id}`} data-individual="" className={s.rigCaption}>Select Reassign beside a pulled-back rig.</div>}
            {reassign && !individual && <div className={s.rigActions} id={`reassign-${b.booking_id}`}>
              <strong className={s.rigCaption}>All rigs returned · Replacement needed</strong>
              {preparation}
            </div>}
            <TicketDetails b={b} team="qc" hub={hubName.get(b.hub) ?? b.hub}>
              <span><Chip b={b} now={now} /></span>
              {!reassign && preparation}
              {admin && <AdminCancel b={b} from="qc" />}
            </TicketDetails>
          </div>
        );
      })}
      </div>

      <h2 className={`${s.queueHeading} ${s.preparedHeading}`}>Prepared rigs ({prepared.length})</h2>
      <nav className={s.row} aria-label="Prepared ticket status">
        {sections.map(({id, title, tone, tickets}) => (
          <a key={id} href={`#${id}`} className={`${s.qcStatus} ${tone}`}>{title} ({tickets.length})</a>
        ))}
        <span className={s.pullLegend}>Pull back available ({pullCount})</span>
      </nav>
      <p className={`${s.muted} ${s.small}`}>After a physical return, select Reassign beside that rig, enter its replacement IC number and choose Update. IM issues the replacement.</p>
      {sections.map(({id, title, tone, tickets}) => (
        <section key={id} className={s.preparedSection} aria-labelledby={id}>
          <h3 id={id} className={`${s.ticketBand} ${tone}`}>{title} ({tickets.length})</h3>
          {!tickets.length ? <p className={s.muted}>No {title.toLowerCase()} tickets{filtered ? " for these filters" : ""}.</p> :
            <div className={s.cardGrid}>
              {qcCards(tickets, (b, idx) => (
                <div key={b.booking_id} className={qcCard(b)}>
                  {isOpen(b) && b.reported_at && <p className={s.alert}>FO reported · Ready for IM handover</p>}
                  {head(b, idx)}
                  <TicketDetails b={b} team="qc" hub={hubName.get(b.hub) ?? b.hub}>
                    <span><Chip b={b} now={now} /></span>
                    <ChangeAllocation b={b} from="qc" />
                    {admin && <AdminCancel b={b} from="qc" />}
                  </TicketDetails>
                </div>
              ), true)}
            </div>}
        </section>
      ))}
    </>
  );
}

/* ---------------- IM ---------------- */

function ImView({ held, owner, admin, people, rows, hubs, hubName, now, today, sp }: {
  held: Map<string, HeldAccessory[]>;
  owner: string; admin: boolean;
  people: PersonRow[];
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; today: string; sp: Record<string, string | string[] | undefined>;
}) {
  const byPerson = new Map(people.map(p => [p.person_id, p]));
  const reportingFos = people.filter(activeFieldPerson)
    .map(p => ({ id: p.person_id, label: `${p.name}${p.mobile ? ` · ${p.mobile}` : ""}` }));
  const q = (one(sp.q) || "").trim().toLowerCase();
  const loc = one(sp.loc) || "";
  const rawDate = one(sp.date) || "";
  const day = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && Number.isFinite(Date.parse(rawDate)) &&
    istDay(Date.parse(rawDate)) === rawDate ? rawDate : "";
  const requestedTeam = one(sp.team);
  const team = requestedTeam === "QC" || requestedTeam === "IM" ? requestedTeam : "";
  const filtered = !!(q || loc || day || team);
  // Bookings outside Bangalore: the IM sets the rigs aside and marks them ready here (no QC team there).
  const byIm = imPreparesFor(hubs);
  const matches = rows
    .filter((b) => !b.cancel_at && (!day || istDay(t(b.report_at)) === day))
    .filter((b) => !team || team === (!needsQc(b) || byIm(b) ? "IM" : "QC"))
    .filter((b) => !loc || b.hub === loc)
    .filter((b) => !q || b.fo_name.toLowerCase().includes(q) || (b.fo_phone ?? "").includes(q) || b.rig_ids.toLowerCase().includes(q)
      || allocationSlots(b).some(s => s.id.toLowerCase().includes(q) || s.next?.toLowerCase().includes(q)));
  // A visit that ran past midnight must still appear in Done when cleared today.
  // An explicit reporting date is already applied in matches above.
  const list = matches
    .filter((b) => day || isOpen(b) || (b.issued_at && !b.exit_at) || istDay(t(b.exit_at || b.report_at)) === today)
    .sort(preparationOrder);
  const openList = list.filter((b) => !b.exit_at && !b.leave_at);
  const arriving = openList.filter(b => !b.issued_at);
  const clearOut = openList.filter(b => b.issued_at).sort((a, b) => t(a.issued_at) - t(b.issued_at));
  const issued = clearOut.find(b => b.booking_id === one(sp.ticket));
  const nextFo = arriving.find(b => isOpen(b) && b.reported_at);
  const doneList = list.filter(b => b.exit_at && !b.leave_at);
  const onLeave = list.filter(b => b.leave_at);
  const todays = matches.filter((b) => istDay(t(b.report_at)) === (day || today));
  const waiting = matches.filter((b) => b.reported_at && !b.issued_at && !b.leave_at).length;
  const st = trackerStats(todays, now, "seconds");
  // A step button; shown greyed out (not clickable) when it isn't the next step yet.
  // A step already done shows when and who, e.g. "FO reported ✓ 6:40 pm · Ashish km".
  const doneBy = (at: string, by: string) => (at ? ` ✓ ${clock(at)}${by ? ` · ${by}` : ""}` : "");
  const stepBtn = (b: QcBooking, value: string, label: string, on: boolean, small = false, done = "") =>
    on ? (
      <form data-ticket-action="imStep" action={imStep}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="step" value={value} />
        {value === "reported" && !b.fo_id && <label className={s.field}>Verify FO: {b.fo_name}
          <FoPicker fos={reportingFos} />
        </label>}
        <OnceButton className={small ? `${s.btn} ${s.ghost} ${s.sm}` : s.tkGhost}>{label}</OnceButton>
      </form>
    ) : (
      <button type="button" className={s.tkGhost} disabled>{label}{done}</button>
    );
  return (
    <>
      {issued && <IssuedTicket key={issued.booking_id} ticket={issued.booking_id}>
        <strong>{issued.fo_name} · {hubName.get(issued.hub) ?? issued.hub}</strong>
        {businessOf(issued) && <span>{businessOf(issued)}</span>}
        <span className={s.tkLine}>Ticket: {issued.booking_id}</span>
        {rigList(issued).length > 0 && <span>Rigs: {rigList(issued).join(", ")}</span>}
        <StepLog b={issued} />
        <ReturnHistory ticket={issued.booking_id} returnedAt={`${issued.returned_at}:${issued.release_log?.length ?? 0}`} />
        {one(sp.ok)?.includes("receipt could not be scheduled") && <p className={s.alert}>The receipt could not be scheduled.</p>}
        <ClearOut b={issued} canConfirm={!!owner} />
      </IssuedTicket>}
      {nextFo && <div role="alert" className={`${s.alert} ${s.priorityNotice}`}>
        <div><strong>First priority: {nextFo.fo_name}</strong>Reported {time(nextFo.reported_at)} · {nextFo.ready_at ? "Ready for handover" : "Waiting for rigs"}</div>
        <a href="#im-queue">View first ticket</a>
      </div>}
      <div className={s.stats}>
        <div className={s.stat}><b>{todays.length}</b><span>FOs booked for {day || "today"}</span></div>
        <div className={s.stat}><b>{waiting}</b><span>FOs waiting now</span></div>
        <div className={s.stat}><b>{minuteSeconds(st.avgWait)}</b><span>Avg FO wait {day || "today"} (reported → issued)</span></div>
        <a className={s.stat} href="#im-clear-out"><b>{clearOut.length}</b><span>FO clear out · Pending ↓</span></a>
        <a className={`${s.stat} ${s.doneStat}`} href="#im-completed"><b>{doneList.length}</b><span>FO clear out · Done ↓</span></a>
      </div>
      <FilterForm className={s.row} style={{ alignItems: "flex-end" }}>
        <input type="hidden" name="view" value="im" />
        <label className={s.field}>Search FO name
          <input name="q" defaultValue={one(sp.q) || ""} placeholder="Name, phone or IC number" className={s.input} style={{ width: 220 }} />
        </label>
        <label className={s.field}>Location
          <select name="loc" defaultValue={loc} className={s.input}>
            <option value="">All</option>
            {hubs.filter((h) => h.active !== "false").map((h) => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
          </select>
        </label>
        <label className={s.field}>Reporting date (IST)
          <input type="date" name="date" defaultValue={day} className={s.input} />
        </label>
        <label className={s.field}>Prep team
          <select name="team" defaultValue={team} className={s.input}>
            <option value="">All teams</option>
            <option value="QC">QC team</option>
            <option value="IM">IM team</option>
          </select>
        </label>
        <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Show</button>
        {filtered && <Link href="/qc-tracker?view=im" className={s.small}>Clear</Link>}
        <RefreshButton manualOnly />
      </FilterForm>
      {[
        { id: "im-queue", title: "FOs arriving · reported first", group: arriving, tone: s.ongoing,
          empty: filtered ? "No arriving FOs match these filters." : "No FOs arriving." },
        { id: "im-clear-out", title: "FO clear out · Pending", group: clearOut, tone: s.clearOut,
          empty: filtered ? "No FOs awaiting clear out match these filters." : "No FOs awaiting clear out." },
        { id: "im-completed", title: "Tickets completed", group: doneList, tone: s.completed,
          empty: filtered ? "No completed tickets match these filters." : "No completed tickets today." },
        ...(onLeave.length ? [{ id: "im-leave", title: "FO on leave", group: onLeave, tone: s.closedOther, empty: "" }] : []),
      ].map(({ id, title, group, empty, tone }) => (
      <Fragment key={id}>
      <h2 id={id} className={`${s.ticketBand} ${s.queueHeading} ${tone}`}>{title} ({group.length})</h2>
      {!group.length && <p className={s.muted}>{empty}</p>}
      <div className={s.cardGrid}>
        {group.map((b) => {
          const n = Number(b.rigs) || 0;
          const ready = !!b.ready_at || !!b.issued_at;
          const conflict = handoverConflict(b, owner);
          const person = byPerson.get(b.fo_id);
          const verify = isOpen(b) && !!b.reported_at && !matchesBookedOfficer(b, person);
          const reportButton = stepBtn(b, "reported", "FO reported", isOpen(b) && !b.reported_at && !b.hand_at, false, doneBy(b.reported_at, b.reported_by));
          const done = !!(b.exit_at || b.leave_at);
          return (
            <div id={`im-${b.booking_id}`} tabIndex={-1} key={b.booking_id} className={`${s.tk} ${s.qcCard} ${tone} ${isOpen(b) && b.reported_at ? s.priorityTicket : ""}`}>
              {isOpen(b) && b.reported_at && <p className={s.alert}>Priority · FO reported {time(b.reported_at)} · {verify ? "Verify recipient" : ready ? "Ready for handover" : "Waiting for rigs"}</p>}
              <div className={s.tkHead}>
                <b>{b.fo_name} · {n} rig{n === 1 ? "" : "s"}</b>
                {isLateFo(b) && <span className={`${s.chip} ${s.red}`}>Late FO</span>}
              </div>
              {businessOf(b) && <span className={s.tkLine} style={{overflowWrap:"anywhere"}}>Business: <b>{businessOf(b)}</b>{siteOf(b) && ` · ${siteOf(b)}`}</span>}
              <span className={s.tkLine}>Ops: <b>{b.created_by_name || "—"}</b> · Location: <b>{hubName.get(b.hub) ?? b.hub}</b></span>
              <span className={s.tkLine}>FO reporting {time(b.report_at)}{b.reported_at ? ` · reported ${time(b.reported_at)}` : ""}</span>
              {b.releasedAfterQc && <p className={s.alert}>QC changed for {b.releasedAfterQc}. A fresh allocation is required before handover.</p>}
              <HeldAccessories name={b.fo_name} items={held.get(b.booking_id)} />
              {b.issued_at && pendingSwaps(b).length > 0 && <div className={s.tkForm}>
                <strong>Replacement ready: {pendingSwaps(b).join(", ")}</strong>
                {conflict ? <span>{conflict}</span> : <form action={imStep}>
                  <input type="hidden" name="id" value={b.booking_id} />
                  <input type="hidden" name="step" value="replacement" />
                  <input type="hidden" name="version" value={swapVersion(b)} />
                  <button className={s.tkBtn}>{b.handover_owner ? "Resume replacement" : "Issue replacement"}</button>
                </form>}
                {b.handover_owner && (!conflict || admin) && <form action={imStep}>
                  <input type="hidden" name="id" value={b.booking_id} />
                  <input type="hidden" name="step" value="releaseReplacement" />
                  <input type="hidden" name="version" value={swapVersion(b)} />
                  <button className={s.tkGhost}>Release replacement handover</button>
                </form>}
              </div>}
              <TicketDetails b={b} team="im" hub={hubName.get(b.hub) ?? b.hub} prepares={byIm(b)}>
                <span><Chip b={b} now={now} byIm={byIm(b)} /></span>
                {verify && ready && !conflict && (b.fo_id && !activeFieldPerson(person) ? (
                  <p className={s.alert}>This officer is missing, inactive or no longer an FO or IFO. Ask an admin to check Manage people before handover.</p>
                ) : (
                  <form data-ticket-action="imStep" action={imStep} className={s.tkForm} key={`${b.fo_id}:${person?.name}`}>
                    <input type="hidden" name="id" value={b.booking_id} />
                    <input type="hidden" name="step" value="verifyRecipient" />
                    <input type="hidden" name="previousFo" value={b.fo_id} />
                    {person ? <>
                      <span className={s.alert}>Name changed from {b.fo_name} to {person.name} {person.mobile}. Confirm this is the same person before handover.</span>
                      <input type="hidden" name="fo" value={person.person_id} />
                      <input type="hidden" name="currentName" value={person.name} />
                    </> : <label className={s.field}>Verify reporting FO: {b.fo_name}<FoPicker fos={reportingFos} /></label>}
                    <OnceButton className={s.btn}>Confirm recipient</OnceButton>
                  </form>
                ))}
                {verify && ready && !conflict && b.fo_id && needsQc(b) && stepBtn(b, "correctRecipient", "Choose a different recipient", true)}
                {((!ready && !done) || (done && b.reported_at)) && reportButton}
                {awaitingRigs(b) && <p className={s.alert}>FO reported — make rigs ready</p>}
                {!ready && byIm(b) && !b.hand_at && isOpen(b) && !needsReassignment(b) ? (
                  <PrepareRigs b={b} team="im">
                    <strong>{b.fo_name} · {n} rig{n === 1 ? "" : "s"}</strong>
                    {businessOf(b) && <span className={s.tkLine}>Business: <b>{businessOf(b)}</b></span>}
                    <span className={s.tkLine}>Ops: {b.created_by_name || "—"} · Location: {hubName.get(b.hub) ?? b.hub}</span>
                    <span className={s.tkLine}>Reporting: {time(b.report_at)}</span>
                    <span className={s.tkLine}>IC numbers: {rigList(b).join(", ") || "not set aside yet"}</span>
                    <span><Chip b={b} now={now} byIm /></span>
                  </PrepareRigs>
                ) : done ? (
                  <span className={`${s.muted} ${s.small}`}>{b.leave_at ? "FO on leave" : "Done"}</span>
                ) : !ready ? (
                  <span className={`${s.muted} ${s.small}`}>{byIm(b) ? "Reassign the pulled-back rigs before handover." : "Handover opens once QC marks the rigs ready."}</span>
                ) : (
                  <>
                    {/* 1 FO reported → 2 Assets handover (opens the Send window with the rigs and FO filled in) →
                        3 Assets issued (never clicked: marked by the send itself) → 4 IM confirms physical handover → 5 FO clear out. */}
                    <div className={s.tkPair}>
                      {reportButton}
                      {!b.issued_at && stepBtn(b, "handover", b.handover_owner ? (conflict ? "Handover in progress" : "Resume handover") : "Assets handover", !verify && !conflict && !!b.reported_at && !b.issue_batch && !b.leave_at, false, doneBy(b.hand_at, b.hand_by))}
                    </div>
                    {b.handover_owner && !b.issued_at && <>
                      <span className={s.small}>{conflict || "You started this handover. Resume to finish sending."}</span>
                      {admin && conflict && ready && needsQc(b) && <Link className={s.btn} href={`/handover/send?qcBooking=${encodeURIComponent(b.booking_id)}`}>Review recipient as admin</Link>}
                      {(!conflict || admin) && <form data-ticket-action="imStep" action={imStep}>
                        <input type="hidden" name="id" value={b.booking_id} />
                        <input type="hidden" name="step" value="release" />
                        <OnceButton className={`${s.btn} ${s.ghost} ${s.sm}`} confirm="Release this unfinished handover so another IM can start it? No items will be sent.">Release handover</OnceButton>
                      </form>}
                    </>}
                    <button type="button" className={s.tkBtn} disabled>
                      {b.issued_at ? `Assets issued${doneBy(b.issued_at, b.issued_by)}` : "Assets issued to FO"}
                    </button>
                    {b.reported_at && !b.issued_at && needsQc(b) && (
                      <span className={s.small}>
                        Send items records the issue. Confirm physical handover afterwards.
                      </span>
                    )}
                    {b.issued_at && <ClearOut b={b} canConfirm={!!owner} />}
                    {!b.hand_at && !b.handover_owner && !b.leave_at && stepBtn(b, "leave", "FO on leave", true, true)}
                  </>
                )}
                {byIm(b) && <ChangeAllocation b={b} from="im" />}
                {admin && <AdminCancel b={b} from="im" />}
                {!admin && activeBooking(b) && ready && (
                  <details className={s.disclosure}>
                    <summary style={{ color: "var(--error-text)" }}>Cancel</summary>
                    <form data-ticket-action="imCancel" action={imCancel} className={s.row} style={{ marginTop: 6 }}>
                      <input type="hidden" name="id" value={b.booking_id} />
                      <CancelFields />
                      <button className={`${s.btn} ${s.danger} ${s.sm}`}>Cancel booking</button>
                    </form>
                  </details>
                )}
              </TicketDetails>
            </div>
          );
        })}
      </div>
      </Fragment>
      ))}
      <p className={`${s.muted} ${s.small}`}>&ldquo;Assets issued&rdquo; also records the rigs as sent to the FO in the inventory, and emails the FO the receipt, same as Send items. &ldquo;FO clear out&rdquo; closes the booking; take returned rigs back on Receive items.</p>
    </>
  );
}

/* ---------------- Records ---------------- */

function RecordsView({ rows, hubs, hubName, now, sp, today, isAdmin }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
  isAdmin: boolean;
}) {
  const byIm = imPreparesFor(hubs);
  const archive = one(sp.archive) === "auto";
  const from = one(sp.from) || (archive ? "" : today);
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const q = one(sp.q) || "";
  const text = Object.fromEntries(RECORD_TEXT_FILTERS.map((k) => [k, (one(sp[k]) || "").slice(0, 100)])) as Record<(typeof RECORD_TEXT_FILTERS)[number], string>;
  const shown = filterBookings(rows.filter(b => autoCancelled(b) === archive), { from, to, hub, q, ...text }).sort((a, b) => t(b.report_at) - t(a.report_at));
  const qs = new URLSearchParams({ from, to, ...(hub ? { hub } : {}), ...(q ? { q } : {}), ...Object.fromEntries(Object.entries(text).filter(([, v]) => v)) });
  qs.set("archive", archive ? "auto" : "regular");
  // Big numbers: finished cycles, FO wait (reported → issued), whole cycle (booked → clear out).
  const avg = (list: number[]) => (list.length ? list.reduce((n, v) => n + v, 0) / list.length : null);
  const span = (a: string, b: string) => (a && b ? (t(b) - t(a)) / 60_000 : NaN);
  const liveRecords = shown.filter(b => !b.cancel_at);
  const visibleRecords = shown.slice(0, 300);
  const completed = liveRecords.filter((b) => b.exit_at).length;
  const avgWait = avg(liveRecords.map((b) => span(b.reported_at, b.issued_at)).filter((m) => Number.isFinite(m) && m >= 0));
  const avgCycle = avg(liveRecords.map((b) => span(b.created_at, b.exit_at)).filter((m) => Number.isFinite(m) && m >= 0));
  const day = (v: string) => (v ? new Date(t(v)).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric" }) : "—");
  const textField = (k: (typeof RECORD_TEXT_FILTERS)[number], label: string, placeholder: string) => (
    <label className={s.field}>{label}<input name={k} defaultValue={text[k]} placeholder={placeholder} autoComplete="off" /></label>
  );
  return (
    <>
      <nav className={s.row} aria-label="Record type">
        <Link className={`${s.btn} ${archive ? s.ghost : ""}`} href="/qc-tracker?view=records">Cycle records</Link>
        <Link className={`${s.btn} ${archive ? "" : s.ghost}`} href="/qc-tracker?view=records&archive=auto">Auto-cancelled ({rows.filter(autoCancelled).length})</Link>
      </nav>
      {archive && <p>At midnight IST after the scheduled reporting day, unsent tickets release their rigs, even if marked Ready.</p>}
      <FilterForm key={`${from}:${to}`} className={s.card}>
        <input type="hidden" name="view" value="records" />
        {archive && <input type="hidden" name="archive" value="auto" />}
        <b>{archive ? "Filter auto-cancelled tickets" : "Filter cycle records"}</b>
        <div className={s.filterGrid}>
          <label className={s.field}>From date (reporting)<input type="date" name="from" defaultValue={from} /></label>
          <label className={s.field}>To date<input type="date" name="to" defaultValue={to} /></label>
          {textField("fo", "FO name", "Type FO name")}
          {textField("ops", "Ops name", "Type Ops name")}
          {textField("ic", "IC number", "IC-123")}
          {textField("qc", "QC name", "Type QC name")}
          {textField("im", "IM name", "Type IM name")}
          <label className={s.field}>Location
            <select name="hub" defaultValue={hub}>
              <option value="">All locations</option>
              {hubs.filter((h) => h.active !== "false").map((h) => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
            </select>
          </label>
        </div>
        <div className={s.row}>
          <button className={s.btn}>Show</button>
          <Link href={archive ? "/qc-tracker?view=records&archive=auto" : "/qc-tracker?view=records"} className={`${s.btn} ${s.ghost}`} style={{ textDecoration: "none" }}>Reset</Link>
          <DownloadExcel href={`/api/qc-tracker?${qs}`} label="Download in Excel" style={{ padding: "8px 14px", border: "1px dashed currentColor", borderRadius: 8, fontWeight: 600 }} />
        </div>
      </FilterForm>
      {!archive && <div className={s.bigStats}>
        <div className={s.bigStat}><b>{completed}</b><span>Cycles completed (FO clear out)</span></div>
        <div className={s.bigStat}><b>{minuteSeconds(avgWait)}</b><span>Avg FO wait (reported to issued)</span></div>
        <div className={s.bigStat}><b>{minuteSeconds(avgCycle)}</b><span>Avg total cycle (booked to clear out)</span></div>
      </div>}
      <p className={`${s.muted} ${s.small}`}>{shown.length} record(s) match{shown.length > 300 ? " (showing the latest 300; the Excel has all)" : ""}</p>
      <div className={s.tableWrap}>
        <table className={`${s.table} ${s.recTable}`}>
          <thead><tr>
            {archive ? <th>Cancellation</th> : <th aria-label="Select" />}<th>Date</th><th>Business</th><th>Road</th><th>Total time</th><th>FO reporting</th><th>FO (Aadhaar name)</th><th>Phone</th><th>Ops</th><th>Rigs</th><th>Equipment</th>
            <th>IC numbers</th><th>QC</th><th>IM</th><th>Booked</th><th>QC prepare</th><th>Ready</th><th>Reporting time</th><th>Reported</th>
            <th>Handover started</th><th>Issued</th><th>Physical handover</th><th>Clear out</th><th>Status</th>
          </tr></thead>
          <tbody>
            {!shown.length && <tr><td colSpan={24} className={s.muted}>No bookings for these filters.</td></tr>}
            {visibleRecords.map((b) => (
              <tr key={b.booking_id}>
                <td>
                  {archive ? (
                    <div style={{ minWidth: 200, whiteSpace: "normal" }}>
                      <b>Auto-cancelled · {time(b.cancel_at)}</b>
                      <div className={s.small}>By {b.cancel_by} · {b.cancel_reason}</div>
                      <div className={s.small}>Ticket: {b.booking_id}</div>
                    </div>
                  ) : isAdmin && activeBooking(b) && (
                    <input type="checkbox" name="ids" value={b.booking_id} form="cancel-selected" aria-label={`Select ${b.fo_name}`} />
                  )}
                </td>
                <td>{day(b.report_at)}</td>
                <td style={{ minWidth: 140, whiteSpace: "normal" }}>{businessOf(b) || "—"}</td>
                <RoadCells b={b} />
                <td><b>{b.fo_name}</b><br /><span className={`${s.muted} ${s.small}`}>{hubName.get(b.hub) ?? b.hub}</span></td>
                <td>{b.fo_phone || "—"}</td>
                <td>{b.created_by_name || "—"}{b.late_booking === "yes" && <><br /><span className={`${s.chip} ${s.amber}`}>Late booking</span></>}</td>
                <td>{Number(b.rigs) || 0}</td>
                <td className={s.small} style={{ minWidth: 260, whiteSpace: "normal" }}>{kitCounts(b).map((c, i) => (c ? `${KIT_PER_RIG[i].name} × ${c}` : "")).filter(Boolean).join(", ") || "—"}</td>
                <td>{rigList(b).join(", ") || "—"}<ReturnHistory ticket={b.booking_id} returnedAt={`${b.returned_at}:${b.release_log?.length ?? 0}`} /></td>
                <td>{b.ready_by || b.prep_by || "—"}</td>
                <td>{b.issued_by || b.hand_by || b.reported_by || "—"}</td>
                <td>{time(b.created_at)}</td>
                <td>{time(b.prep_at)}</td>
                <td>{time(b.ready_at)}</td>
                <td>{time(b.report_at)}</td>
                <td>{time(b.reported_at)}{isLateFo(b) && <><br /><span className={`${s.chip} ${s.red}`}>Late FO</span></>}</td>
                <td>{time(b.hand_at)}</td>
                <td>{time(b.issued_at)}</td>
                <td>{b.confirmed_at ? `${time(b.confirmed_at)} · ${b.confirmed_by}` : "—"}</td>
                <td>{time(b.exit_at)}</td>
                <td><Chip b={b} now={now} byIm={byIm(b)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isAdmin && !archive && visibleRecords.some(activeBooking) && <form id="cancel-selected" action={cancelSelected} className={s.row}>
        {Object.entries({ from, to, hub, q }).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <span className={s.small}><b>Cancel selected:</b></span>
        <CancelFields />
        <ConfirmButton className={`${s.btn} ${s.danger} ${s.sm}`} message="Cancel the selected active tickets? This cannot be undone. Issued assets and receipts will not be reversed.">Cancel selected</ConfirmButton>
      </form>}
    </>
  );
}

async function UploadSheet({ hubs, now, fos }: { hubs: HubRow[]; now: number; fos: BookingFo[] }) {
  await requireRole(...QC_TRACKER_BOOK_ROLES);
  const sheet = await readHubSheet();
  const cities = [...new Set(hubs.filter((h) => h.active !== "false").map((h) => (h.city || h.name).trim()))].sort((a, b) => a.localeCompare(b));
  const hubList = cities
    .map((city) => {
      const row = sheet.rows.find((r) => sameCity(r.city, city));
      return { city, hasSpot: !!row?.fields.some((f) => f.section === "map" && parseLatLng(f.value)) };
    })
    .filter((h) => sheet.rows.some((r) => sameCity(r.city, h.city)));
  return (
    <UploadBooking
      fos={fos}
      hubs={hubList}
      tomorrow={istDay(now + 86_400_000)}
      mapsSource={mapsSource()}
      kit={KIT_PER_RIG}
      preview={previewBookingSheet}
      book={bookSheetRows}
    />
  );
}

/** Road time (and km), total time (road + prep and buffer) and FO reporting time of a booking. */
function RoadCells({ b }: { b: QcBooking }) {
  const r = roadOf(b);
  return (
    <>
      <td style={{ whiteSpace: "nowrap" }}>{r ? <>{minutesText(r.roadMin)}{r.km !== undefined && <><br /><span className={`${s.muted} ${s.small}`}>{r.km} km</span></>}</> : "—"}</td>
      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r ? minutesText(r.totalMin) : "—"}</td>
      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{b.report_at ? IST_CLOCK.format(new Date(Date.parse(b.report_at))) : "—"}</td>
    </>
  );
}

/** Only the IM view offers clear out, after physical handover confirmation. */
function ClearOut({ b, canConfirm }: { b: QcBooking; canConfirm: boolean }) {
  if (pendingSwaps(b).length) return <span className={s.small}>Issue the replacement before clear out.</span>;
  if (b.exit_at) return <button type="button" className={s.tkBtn} disabled>FO cleared out ✓ {clock(b.exit_at)}{b.exit_by ? ` · ${b.exit_by}` : ""}</button>;
  if (!b.issued_at || b.cancel_at) return <button type="button" className={s.tkBtn} disabled>FO clear out</button>;
  if (!b.confirmed_at) return <>
    {canConfirm ? (
      <ConfirmHandover id={b.booking_id} name={b.fo_name} foId={b.fo_id} batch={b.issue_batch} issuedAt={b.issued_at} />
    ) : <span className={s.small}>Waiting for IM to confirm assets handover.</span>}
    <button type="button" className={s.tkBtn} disabled>FO clear out</button>
  </>;
  return <>
    <p className={s.muted}>Mark clear out only when the FO leaves.</p>
    <form data-ticket-action="imStep" action={imStep}>
      <input type="hidden" name="id" value={b.booking_id} />
      <input type="hidden" name="step" value="exit" />
      <OnceButton className={s.tkBtn} confirm={`Clear out ${b.fo_name}? This ends the cycle for this booking.`}>FO clear out</OnceButton>
    </form>
  </>;
}

/** Time of day only, e.g. "6:40 pm" (the date is on the card already). */
function clock(v: string) {
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" }) : "—";
}

/** Who did each step on a ticket, in order. Steps not done yet are left out. */
function StepLog({ b }: { b: QcBooking }) {
  const steps: [string, string, string][] = [
    ["Started preparing", b.prep_at, b.prep_by],
    ["Marked ready", b.ready_at, b.ready_by],
    ["FO reported", b.reported_at, b.reported_by],
    ["FO on leave", b.leave_at, b.leave_by],
    ["Handover started", b.hand_at, b.hand_by],
    ["Assets issued", b.issued_at, b.issued_by],
    ["Assets handover confirmed", b.confirmed_at, b.confirmed_by],
    ["FO clear out", b.exit_at, b.exit_by],
  ];
  const done = steps.filter(([, at]) => at);
  if (!done.length) return null;
  return (
    <span className={s.tkLine}>
      {done.map(([label, at, by], i) => (
        <Fragment key={label}>{i > 0 && <br />}{label}: <b>{by || "—"}</b> · {clock(at)}</Fragment>
      ))}
    </span>
  );
}
