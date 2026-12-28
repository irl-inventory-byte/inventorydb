import FlaggedOfficers from "./FlaggedOfficers";
import ReturnHistory from "./ReturnHistory";
import { BookingOfficer, SingleBooking } from "./BookingReview";
import { bookingFo, cityOfHub, type BookingFo, type Location } from "./booking-roster";
import { bookingCityKey } from "@/lib/booking-sheet";
import CycleTimes from "./CycleTimes";
import { cycleTimes } from "./cycle-times";
import ConfirmHandover from "./ConfirmHandover";
import ReportingAlert from "./ReportingAlert";
import { reportingList } from "./reporting-list";
import IssuedTicket from "./IssuedTicket";
import { replacementNeeded } from "@/lib/rig-replacement";
import HeldAccessories from "./HeldAccessories";
import { heldAccessories, type HeldAccessory } from "@/lib/qc-return";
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
  isOpen,
  awaitingRigs, preparationOrder,
  kitCounts,
  needsQc,
  rigList,
  SD_CARD_NOTE,
  stageOf,
  toLocalInput,
  trackerStats,
  CANCEL_REASONS,
  LATE_CLEARED_KEY,
  lateCounts,
  REPEAT_LATE_MIN,
  businessOf,
  siteOf,
  roadOf,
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
  prepareBooking, pullBack, startPrep, previewBookingSheet, bookSheetRows, saveLateComment,
} from "./actions";
import UploadBooking from "./UploadBooking";
import { icForEmail, sameCity } from "@/lib/booking-sheet";
import { readHubSheet, parseLatLng } from "@/lib/hub-sheet";
import { mapsSource } from "@/lib/route-time";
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
const STEP_DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
/** A step's time on two lines: "11 Dec" then "5:36:12 pm". */
const stepWhen = (v: string) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? <>{v}</> : <>{STEP_DAY.format(d)}<br />{STEP_TIME.format(d)}</>;
};
const minsAgo = (v: string, now: number) => Math.max(0, Math.round((now - t(v)) / 60_000));

function Chip({ b, now, byIm = false }: { b: QcBooking; now: number; byIm?: boolean }) {
  const st = stageOf(b, now);
  let text = stageLabel(st, byIm);
  if (st === "waiting") text = `FO waiting ${minsAgo(b.reported_at, now)} min`;
  return <span className={`${s.chip} ${s[STAGE_TONE[st]]}`}>{text}</span>;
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

/** Left-edge colour of a booking card, by its stage. */
const EDGE: Record<string, string> = { grey: "#a3a3a3", blue: "var(--link-text)", green: "var(--ok-text)", amber: "var(--warn-text)", red: "var(--error-text)", dark: "var(--foreground)" };
const edge = (b: QcBooking, now: number) => ({ borderLeftColor: EDGE[STAGE_TONE[stageOf(b, now)]] });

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
  if (b.cancel_at) return null;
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

// Unlike isOpen (rig preparation), Ops tracks issued tickets until FO clear out.
function activeBooking(b: QcBooking) {
  return !b.exit_at && !b.leave_at && !b.cancel_at;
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
        avgWait={trackerStats(todays, now).avgWait}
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
              {(view === "qc" ? ["Enter IC numbers", "Start preparation"] :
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
      <div className={s.page}>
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
        <TicketQueue><QcView admin={admin} all={rows} hubs={hubs} hubName={hubName} now={now} today={today} sp={sp} byReport={byReport} /></TicketQueue>
      )}
      {view === "im" && <TicketQueue><ImView held={await heldAccessories(store, rows, checks)} owner={handoverOwner(user)} admin={admin} people={people} rows={rows} hubs={hubs} hubName={hubName} now={now} today={today} sp={sp} /></TicketQueue>}
      {view === "fo" && <FoAnalyticsView rows={rows} hubs={hubs} hubName={hubName} now={now} sp={sp} today={today} canComment={user.role === "admin" || user.role === "ic"} isAdmin={user.role === "admin"} />}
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
  admin: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1" /></>,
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
              <div><b>{avgWait === null ? "—" : `${avgWait} min`}</b><span>avg FO wait today</span></div>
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
        <div className={s.adminRow}>
          <Link href="/admin/people" className={s.adminCard}>
            <span className={s.adminIcon} aria-hidden>{icon("admin", "var(--link-text)")}</span>
            <span style={{ flex: 1 }}><b>Admin</b><br /><span className={s.adminSub}>Users and settings</span></span>
            {late > 0 && <span className={s.adminBadge}>{late} alert{late === 1 ? "" : "s"}</span>}
            <span aria-hidden>→</span>
          </Link>
          <div className={s.reportGrid}>
            {[["records", "Cycle records", "All bookings + Excel"], ["fo", "FO analytics", "Late, no-show, wait"], ["analytics", "Analytics", "By Ops, location, day"]].map(([k, a, b]) => (
              <Link key={k} href={`/qc-tracker?view=${k}`} className={s.reportCard}>
                <span><b>{a}</b><br /><span className={s.teamSub}>{b}</span></span>
                <span className={s.muted} aria-hidden>→</span>
              </Link>
            ))}
          </div>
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
        <thead><tr><th>{head}</th><th>Bookings</th><th>Rigs</th><th>Issued</th><th>Late FO</th><th>No-show</th><th>Late booking</th><th>Cancelled</th><th>Avg ready (min)</th><th>Avg FO wait (min)</th></tr></thead>
        <tbody>
          {!groups.length && <tr><td colSpan={10} className={s.muted}>No bookings for these filters.</td></tr>}
          {groups.map(([name, list]) => {
            const st = trackerStats(list, now);
            return (
              <tr key={name}>
                <td><b>{name}</b></td><td>{st.bookings}</td><td>{st.rigs}</td><td>{st.issued}</td>
                <td>{st.lateFos ? <span className={`${s.chip} ${s.red}`}>{st.lateFos}</span> : 0}</td>
                <td>{st.noShows}</td><td>{st.lateBookings}</td><td>{st.cancelled}</td>
                <td>{st.avgPrep ?? "—"}</td><td>{st.avgWait ?? "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function groupBy(rows: QcBooking[], key: (b: QcBooking) => string): [string, QcBooking[]][] {
  const m = new Map<string, QcBooking[]>();
  for (const b of rows) {
    const k = key(b) || "—";
    m.set(k, [...(m.get(k) ?? []), b]);
  }
  return [...m].sort((a, c) => c[1].length - a[1].length || a[0].localeCompare(c[0]));
}

const IST_HM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
const IST_DAY_HEAD = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const IST_CLOCK = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });
const FO_STATUS = [
  ["", "All"], ["ontime", "Reported on time"], ["late", "Reported late"], ["reason_missing", "Reason missing"],
  ["reason_done", "Reason filled"], ["not", "Not reported"], ["exit", "FO clear out"],
] as const;

function FoAnalyticsView({ rows, hubs, hubName, now, sp, today, canComment, isAdmin }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
  canComment: boolean; isAdmin: boolean;
}) {
  const byIm = imPreparesFor(hubs);
  const from = one(sp.from) || daysAgo(today, 6);
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const q = one(sp.q) || "";
  const ops = one(sp.ops) || "";
  const tFrom = /^[0-9]{2}:[0-9]{2}$/.test(one(sp.tfrom) || "") ? one(sp.tfrom) : "";
  const tTo = /^[0-9]{2}:[0-9]{2}$/.test(one(sp.tto) || "") ? one(sp.tto) : "";
  const status = one(sp.status) || "";
  // Each booking's reporting result: on time (within the grace), late, not reported (time passed), or not due yet.
  const result = (b: QcBooking) =>
    b.reported_at ? (isLateFo(b) ? "late" : "ontime") : t(b.report_at) > now ? "due" : "not";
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
  const ontime = count("ontime");
  const late = count("late");
  // Late or not reported: these need a reason from Ops.
  const needsReason = (b: QcBooking) => result(b) === "late" || result(b) === "not";
  const noReason = inRange.filter((b) => needsReason(b) && !b.late_comment).length;
  const match = (b: QcBooking) =>
    !status ? true
    : status === "exit" ? !!b.exit_at
    : status === "reason_missing" ? needsReason(b) && !b.late_comment
    : status === "reason_done" ? needsReason(b) && !!b.late_comment
    : result(b) === status;
  const shown = inRange.filter(match).sort((a, b) => t(b.report_at) - t(a.report_at));
  const days = new Map<string, QcBooking[]>();
  for (const b of shown) {
    const d = istDay(t(b.report_at));
    days.set(d, [...(days.get(d) ?? []), b]);
  }
  const yesterday = istDay(now - 86_400_000);
  const keepQs = new URLSearchParams(Object.entries({ from, to, hub, q, ops, tfrom: tFrom, tto: tTo, status }).filter(([, v]) => v)).toString();
  // A tile is also a quick filter.
  const tile = (n: number, label: string, color: string, st: string) => {
    const qs = new URLSearchParams(Object.entries({ view: "fo", from, to, hub, q, ops, tfrom: tFrom, tto: tTo, status: st }).filter(([, v]) => v)).toString();
    return (
      <Link href={`/qc-tracker?${qs}`} className={s.bigStat} style={{ textDecoration: "none", color: "inherit", outline: status === st && st ? `2px solid ${color}` : undefined }}>
        <b style={{ color }}>{n}</b><span>{label}</span>
      </Link>
    );
  };
  const cols = 7;
  return (
    <>
      <div className={s.foTiles}>
        {tile(ontime + late, "FOs reported", "var(--ok-text)", "")}
        {tile(ontime, `On time (within ${LATE_FO_GRACE_MIN} min grace)`, "var(--ok-text)", "ontime")}
        {tile(late, "Reported late", "var(--warn-text)", "late")}
      </div>
      <div className={s.foTiles}>
        {tile(count("not"), "Not reported", "var(--error-text)", "not")}
        {tile(noReason, `Reason missing, late or not reported (due ${LATE_COMMENT_DUE.label})`, "var(--error-text)", "reason_missing")}
        {tile(inRange.filter((b) => b.exit_at).length, "FO clear out", "var(--link-text)", "exit")}
      </div>
      <FilterForm className={`${s.card} ${s.row}`} style={{ alignItems: "flex-end" }}>
        <input type="hidden" name="view" value="fo" />
        <button hidden aria-hidden tabIndex={-1} />
        <label className={s.field}>From<input type="date" name="from" defaultValue={from} className={s.input} /></label>
        <label className={s.field}>To<input type="date" name="to" defaultValue={to} className={s.input} /></label>
        <label className={s.field}>FO name<input name="q" defaultValue={q} placeholder="Type FO name" className={s.input} style={{ width: 160 }} /></label>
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
        <details className={s.disclosure} style={{ margin: 0 }}>
          <summary className={s.small}>Reporting time</summary>
          <div className={s.row}>
            <label className={s.field}>From<input type="time" name="tfrom" defaultValue={tFrom} className={s.input} /></label>
            <label className={s.field}>To<input type="time" name="tto" defaultValue={tTo} className={s.input} /></label>
          </div>
        </details>
        <AutoSubmit />
        <Link href="/qc-tracker?view=fo" className={`${s.btn} ${s.ghost}`} style={{ textDecoration: "none" }}>Reset</Link>
      </FilterForm>
      <p className={s.small} style={{ margin: "0 0 6px" }}>
        <b>Note:</b> Ops in-charge must submit the reason for each late or not-reported FO by <b>{LATE_COMMENT_DUE.label}</b> on the reporting day. Once marked, a reason can&apos;t be changed. Admin reviews after that.
      </p>
      <p className={`${s.muted} ${s.small}`}>{shown.length} record(s)</p>
      <div className={`${s.tableWrap} ${s.scrollBoxTall}`}>
        <table className={`${s.table} ${s.recTable}`}>
          <thead><tr><th>FO</th><th>Ops in-charge</th><th>Location</th><th>Reporting time</th><th>Reported</th><th>Late reason</th><th>Status</th></tr></thead>
          <tbody>
            {!shown.length && <tr><td colSpan={cols} className={s.muted}>No FOs for these filters.</td></tr>}
            {[...days].map(([d, list]) => (
              <Fragment key={d}>
                <tr className={s.dayRow}>
                  <td colSpan={cols}>
                    {d === today ? "Today · " : d === yesterday ? "Yesterday · " : ""}{IST_DAY_HEAD.format(new Date(t(list[0].report_at)))} · {list.length} FO(s)
                  </td>
                </tr>
                {list.map((b) => {
                  const r = result(b);
                  const delay = b.reported_at ? Math.round(minutesBetween(b.report_at, b.reported_at)) : 0;
                  return (
                    <tr key={b.booking_id}>
                      <td><b>{b.fo_name}</b>{businessOf(b) ? <span className={`${s.muted} ${s.small}`} style={{ display: "block" }}>{businessOf(b)}</span> : null}</td>
                      <td>{b.created_by_name || "—"}</td>
                      <td>{hubName.get(b.hub) ?? b.hub}</td>
                      <td>{IST_CLOCK.format(new Date(t(b.report_at)))}</td>
                      <td>
                        {r === "ontime" && <><span className={`${s.chip} ${s.green}`}>On time</span> {IST_CLOCK.format(new Date(t(b.reported_at)))}</>}
                        {r === "late" && <><span className={`${s.chip} ${s.red}`}>{delay} min late</span> {IST_CLOCK.format(new Date(t(b.reported_at)))}</>}
                        {r === "not" && <span className={`${s.chip} ${s.red}`}>{b.leave_at ? "On leave" : "Not reported"}</span>}
                      </td>
                      <td style={{ minWidth: 240 }}>
                        {r === "ontime" ? <span className={s.muted}>—</span> : b.late_comment ? (
                          <>
                            {b.late_comment}
                            {isAdmin && (
                              <span className={`${s.muted} ${s.small}`} style={{ display: "block" }}>
                                {b.late_comment_by} · {time(b.late_comment_at)}{lateCommentState(b) === "after" ? ` · after ${LATE_COMMENT_DUE.label}` : ""}
                              </span>
                            )}
                          </>
                        ) : canComment ? (
                          <form action={saveLateComment} className={s.row} style={{ gap: 6, flexWrap: "nowrap" }}>
                            <input type="hidden" name="id" value={b.booking_id} />
                            <input type="hidden" name="keep" value={keepQs} />
                            <input name="comment" required minLength={3} maxLength={500} placeholder={r === "late" ? "Why was the FO late?" : "Why didn't the FO report?"} className={s.input} style={{ flex: 1, minWidth: 140 }} />
                            <ConfirmButton className={`${s.btn} ${s.sm}`} message="Save this reason? It can't be changed after saving.">Mark</ConfirmButton>
                          </form>
                        ) : <span className={`${s.chip} ${now > lateCommentDue(b) ? s.red : s.amber}`}>Not filled</span>}
                      </td>
                      <td><Chip b={b} now={now} byIm={byIm(b)} /></td>
                    </tr>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AnalyticsView({ rows, hubs, hubName, now, sp, today }: {
  rows: QcBooking[]; hubs: HubRow[]; hubName: Map<string, string>; now: number; sp: Record<string, string | string[] | undefined>; today: string;
}) {
  const from = one(sp.from) || `${today.slice(0, 8)}01`;
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const ops = one(sp.ops) || "";
  const fo = (one(sp.fo) || "").trim();
  const foQ = fo.toLowerCase();
  const team = ["FO", "Ops", "QC", "IM"].includes(one(sp.team) || "") ? one(sp.team) || "" : "";
  const pick = (list: QcBooking[]) => list
    .filter((b) => !ops || b.created_by_name === ops)
    .filter((b) => !foQ || `${b.fo_name} ${b.fo_phone}`.toLowerCase().includes(foQ));
  const shown = pick(filterBookings(rows, { from, to, hub }));
  const opsNames = [...new Set(rows.map((b) => b.created_by_name).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const st = trackerStats(shown, now);
  const live = shown.filter((b) => !b.cancel_at);

  // Late FOs: reported after their reporting time; "beyond grace" is the usual late-FO rule.
  const lateRows = live
    .filter((b) => b.reported_at && minutesBetween(b.report_at, b.reported_at) > 0)
    .map((b) => ({ b, delay: Math.round(minutesBetween(b.report_at, b.reported_at)) }))
    .sort((x, y) => y.delay - x.delay);
  const beyond = lateRows.filter(({ b }) => isLateFo(b)).length;
  const violations = st.lateBookings + beyond;

  // Flagged FOs: late (beyond grace) REPEAT_LATE_MIN+ times in the last 7 days, whatever the dates above.
  const week = pick(filterBookings(rows, { from: daysAgo(today, 6), to: today, hub })).filter((b) => !b.cancel_at && isLateFo(b));
  const flagged = [...groupBy(week, (b) => b.fo_id || b.fo_name)]
    .filter(([, list]) => list.length >= REPEAT_LATE_MIN)
    .map(([, list]) => {
      const opsCount = new Map<string, number>();
      for (const b of list) opsCount.set(b.created_by_name, (opsCount.get(b.created_by_name) ?? 0) + 1);
      return {
        name: list[0].fo_name,
        times: list.length,
        avg: Math.round(list.reduce((n, b) => n + minutesBetween(b.report_at, b.reported_at), 0) / list.length),
        ops: [...opsCount].sort((x, y) => y[1] - x[1])[0]?.[0] || "—",
      };
    })
    .sort((x, y) => y.times - x.times || y.avg - x.avg);

  return (
    <>
      <FilterForm className={`${s.card} ${s.row}`} style={{ alignItems: "flex-end" }}>
        <input type="hidden" name="view" value="analytics" />
        <label className={s.field}>From<input type="date" name="from" defaultValue={from} className={s.input} /></label>
        <label className={s.field}>To<input type="date" name="to" defaultValue={to} className={s.input} /></label>
        <label className={s.field}>FO name or phone<input name="fo" defaultValue={fo} placeholder="Search FO" className={s.input} style={{ width: 170 }} /></label>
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
        <button className={s.btn}>Show</button>
        <Link href="/qc-tracker?view=analytics" className={`${s.btn} ${s.ghost}`} style={{ textDecoration: "none" }}>Reset</Link>
      </FilterForm>

      <div className={s.bigStats4}>
        <div className={s.bigStat}><b>{shown.filter((b) => b.exit_at).length}</b><span>Cycles completed (FO clear out)</span></div>
        <div className={s.bigStat}><b>{st.noShows}</b><span>No-shows</span></div>
        <div className={s.bigStat}><b>{st.cancelled}</b><span>Cancelled (not counted as no-shows)</span></div>
        <div className={s.bigStat}><b>{violations}</b><span>Process violations (late bookings + late FOs)</span></div>
      </div>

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
                <td><span className={`${s.chip} ${isLateFo(b) ? s.red : s.amber}`}>{delay} min</span></td>
                <td>{b.late_comment || <span className={s.muted}>Not filled</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className={s.secHead}>Flagged FOs: repeat lateness (last 7 days)</h2>
      {!flagged.length && <p className={s.muted}>No FO was late {REPEAT_LATE_MIN} or more times in the last 7 days.</p>}
      <FlaggedOfficers key={JSON.stringify([fo, ops, hub, team, from, to])} rows={flagged} />

      <AnalyticsMore equipmentRows={pick(rows.filter(b => !b.cancel_at && (!hub || b.hub === hub)))} live={live} team={team} keep={{ view: "analytics", from, to, fo, ops, hub }} />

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
      {!active.length && <p className={s.muted}>
        {filtered ? "No active bookings match these filters." : "No active bookings."}
        {pipeline.length > 0 && <> <Link href="/qc-tracker?view=ops&booked=active#ops-bookings">View all active bookings ({pipeline.length})</Link></>}
      </p>}
      {[...active, ...finished].map((b, idx) => {
        const canChange = canBook && isOpen(b) && !b.reported_at;
        return (
          <Fragment key={b.booking_id}>
          {idx === active.length && <h2 className={s.secHead}>Tickets completed ({finished.length})</h2>}
          <div className={s.ticket} style={edge(b, now)}>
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
            <ReturnHistory ticket={b.booking_id} returnedAt={b.returned_at} />
            {rigList(b).length > 0 && <p className={`${s.muted} ${s.small}`}>Rigs: {rigList(b).join(", ")}</p>}
            {canBook && b.issued_at && !b.exit_at && !b.cancel_at && <ClearOut b={b} from="ops" />}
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
  const [items, checks] = await Promise.all([store.forTypes(["rig"]).list("items"), store.list("qc_checks")]);
  const qcOf = latestQcMap(checks);
  const aside = new Set(all.filter(isOpen).flatMap(rigList));
  const available = { pass: [] as string[], repaired: [] as string[] };
  const pending = { pass: [] as string[], repaired: [] as string[] };
  for (const i of items) {
    if (i.item_type !== "rig" || aside.has(i.item_id)) continue;
    const qc = qcOf.get(i.item_id);
    if (qc !== "pass" && qc !== "repaired") continue;
    if (i.status === "in_stock") available[qc].push(i.item_id);
    if (i.status === "pending") pending[qc].push(i.item_id);
  }
  const free = new Set([...available.pass, ...available.repaired]);
  return { items, qcOf, free, available, pending };
}

function rigCityCounts({ items, qcOf, free }: Awaited<ReturnType<typeof qcStock>>, hubs: HubRow[]) {
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name).trim()]));
  const m = new Map<string, { stock: number; qc: number; rtd: number; free: number }>();
  for (const i of items) {
    if (i.item_type !== "rig") continue;
    // RTD (repaired, ready to deploy) is counted on its own, not inside "In stock", so the tiles add up.
    const rtd = rigState(i.status, qcOf.get(i.item_id)) === "rtd";
    const incoming = i.status === "pending" && qcOf.get(i.item_id) === "pass";
    if (!rtd && !incoming && !["in_stock", "with_qc"].includes(i.status)) continue;
    const city = cityOf.get(i.current_hub) || i.current_hub || "—";
    const c = m.get(city) ?? { stock: 0, qc: 0, rtd: 0, free: 0 };
    if (rtd) c.rtd++; else if (i.status === "in_stock") c.stock++; else c.qc++;
    if (free.has(i.item_id)) c.free++;
    m.set(city, c);
  }
  const sum = (c: { stock: number; qc: number; rtd: number }) => c.stock + c.qc + c.rtd;
  return [...m].sort((a, c) => sum(c[1]) - sum(a[1]) || a[0].localeCompare(c[0]));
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
          Created {time(b.created_at)}{b.prep_at ? ` · Prepared ${time(b.prep_at)}` : ""}{b.ready_at ? ` · Ready ${time(b.ready_at)}` : ""}{b.issued_at ? ` · Issued ${time(b.issued_at)}` : ""}{b.confirmed_at ? ` · Handover ${time(b.confirmed_at)}` : ""}
        </span>
        {b.note && <span className={s.tkLine}>Note: {b.note}</span>}
        <StepLog b={b} />
        <ReturnHistory ticket={b.booking_id} returnedAt={b.returned_at} />
  </>;
}

function PrepareRigs({ b, team, children }: { b: QcBooking; team: "qc" | "im"; children: React.ReactNode }) {
  const have = rigList(b);
  if (team === "qc") return (
    <PrepDialog quick replacement={!!replacementNeeded(b)} id={b.booking_id} name={b.fo_name} prepared={!!b.prep_at}>
      <form data-ticket-action="prepareBooking" action={prepareBooking} className={s.tkForm}>
        <input type="hidden" name="id" value={b.booking_id} />
        <input type="hidden" name="from" value="qc" />
        <input type="hidden" name="ready" value="1" />
        <input type="hidden" name="qcVersion" value={allocationVersion(b)} />
        {Array.from({ length: Number(b.rigs) }, (_, i) => (
          <div key={`${i}:${have[i] ?? ""}`} className={s.icEntry}>
            <strong>IC number {i + 1}</strong>
            <IcNumber id={have[i] ?? ""} number={i + 1} required />
          </div>
        ))}
        <QcPrepButtons />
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

function TicketDetails({ b, team, children }: { b: QcBooking; team: "qc" | "im"; children: React.ReactNode }) {
  return (
    <>
    {replacementNeeded(b) && <span className={s.alert}>Replacement needed · {rigList(b).length}/{b.rigs} rigs reserved</span>}
    <details className={s.ticketDetails}>
      <summary>Kit, details &amp; actions</summary>
      <div className={s.ticketBody} id={`replacement-${b.booking_id}`} tabIndex={-1}>
        <TicketInfo b={b} />
        {canReassign(b) && rigList(b).filter(id=>/^IC-\d+$/.test(id)).map(id =>
          <Link key={id} className={s.tkGhost} href={`/qc-tracker?view=${team}&move=${encodeURIComponent(id)}`}>Reassign rig {id}</Link>
        )}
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

// Keep cards as keyed siblings so moving into the reported group doesn't reset an open form.
function qcCards(rows: QcBooking[], renderCard: (b: QcBooking, index: number) => React.ReactElement) {
  const groups = new Map<string, QcBooking[]>();
  for (const b of rows) {
    const ms = t(b.report_at);
    const key = isOpen(b) && b.reported_at ? "reported"
      : Number.isFinite(ms) ? istTimestamp(new Date(ms)).slice(0, 13) : "unknown";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(b);
  }
  let index = 0;
  return Array.from(groups).flatMap(([key, tickets]) => {
    const hour = Number(key.slice(-2));
    const label = key === "reported" ? "FOs already reported · longest wait first"
      : key === "unknown" ? "Reporting time unavailable"
      : `${qcDay.format(t(tickets[0].report_at))} · ${hourLabel(hour)}–${hourLabel(hour + 1)} IST`;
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
  const cities = rigCityCounts(stock, hubs);
  const free = stock.free.size;
  const waiting = stock.pending.pass.length + stock.pending.repaired.length;
  const rigGroups = (groups: typeof stock.available) =>
    (["pass", "repaired"] as const).map(key => {
      const ids = groups[key].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return <p key={key} className={s.small} style={{ marginTop: 6 }}>
        <b>{key === "pass" ? "QC passed" : "RTD (repaired)"} ({ids.length})</b>
        <br />
        <span className={s.muted}>{ids.length ? ids.join(", ") : "None right now."}</span>
      </p>;
    });
  const total = cities.reduce((n, [, c]) => ({ stock: n.stock + c.stock, qc: n.qc + c.qc, rtd: n.rtd + c.rtd }), { stock: 0, qc: 0, rtd: 0 });
  const allRigs = total.stock + total.qc + total.rtd;

  // Filters: IC number, FO name or phone, booking city, reporting date from / to.
  const q = (one(sp.q) || "").trim().toLowerCase();
  const city = one(sp.city) || "";
  const from = one(sp.from) || "";
  const to = one(sp.to) || "";
  const filtered = !!(q || city || from || to);
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name).trim()]));
  const cityNames = [...new Set(hubs.filter((h) => h.active !== "false").map((h) => (h.city || h.name).trim()).filter(Boolean))].sort((a, c) => a.localeCompare(c));
  const byIm = imPreparesFor(hubs);
  const priority = all.filter(b => awaitingRigs(b) && !byIm(b)).sort(preparationOrder);
  const base = all
    .filter((b) => needsQc(b) && !b.cancel_at && !byIm(b))
    .filter((b) => !q || b.fo_name.toLowerCase().includes(q) || (b.fo_phone ?? "").includes(q) || (b.rig_ids ?? "").toLowerCase().includes(q))
    .filter((b) => !city || cityOf.get(b.hub) === city)
    .filter((b) => (!from || istDay(t(b.report_at)) >= from) && (!to || istDay(t(b.report_at)) <= to));
  // Still to prepare: open, not ready. FO-waiting ones first, then soonest reporting.
  const toPrepare = base
    .filter((b) => isOpen(b) && !b.ready_at && !b.hand_at)
    .sort(preparationOrder);
  // Prepared (ready): they stay on the page. Without a date filter: still open, or reporting from yesterday on.
  const yesterday = istDay(now - 86_400_000);
  const prepared = base
    .filter((b) => b.ready_at && (filtered || isOpen(b) || canReturnIssued(b) || istDay(t(b.report_at)) >= yesterday))
    .sort(byReport);
  const neededToday = toPrepare
    .filter((b) => istDay(t(b.report_at)) <= today)
    .reduce((n, b) => n + (Number(b.rigs) || 0), 0);

  const head = (b: QcBooking, idx: number) => {
    const n = Number(b.rigs) || 0;
    const due = Math.round((t(b.report_at) - now) / 60_000);
    return (
      <>
        <div className={s.tkHead}>
          <b>#{idx + 1} {b.fo_name}</b>
          {!b.reported_at && !b.ready_at && due > 0 && due < 24 * 60 && <span className={`${s.chip} ${s.amber}`}>In {due >= 60 ? `${Math.floor(due / 60)} h ${due % 60} min` : `${due} min`}</span>}
        </div>
        {businessOf(b) && <span className={s.tkLine}>Business: <b>{businessOf(b)}</b></span>}
        <span className={s.tkLine}>Ops: {b.created_by_name || "—"} · Rigs: <b>{n}</b> · Reporting: <b>{time(b.report_at)}</b></span>
        <span className={s.tkLine}>Location: {hubName.get(b.hub) ?? b.hub}</span>
        <span className={s.tkLine}>IC numbers: <b>{rigList(b).join(", ") || "not set aside yet"}</b></span>
        {b.releasedAfterQc && <p className={s.alert}>QC changed for {b.releasedAfterQc}. Confirm the new rig list and mark ready again.</p>}
      </>
    );
  };
  const pull = (b: QcBooking) => (
    <details key={returnVersion(b)} className={s.disclosure}>
      <summary style={{ color: "var(--error-text)" }}>Pull back rigs</summary>
      <form data-ticket-action="pullBack" action={pullBack} className={s.row} style={{ marginTop: 8 }}>
        <input type="hidden" name="id" value={b.booking_id} />
        {b.issued_at && <>
          <input type="hidden" name="returnVersion" value={returnVersion(b)} />
          <label style={{ flexBasis: "100%", minHeight: 44, overflowWrap: "anywhere" }}>
            <input type="checkbox" name="physicalReturn" value="yes" required /> I physically received all rigs from {b.fo_name} at {hubName.get(b.hub) ?? b.hub}: <b>{rigList(b).join(", ")}</b>.
          </label>
          <span className={s.small}>These rigs will need a fresh QC check. Other items stay with the recipient.</span>
        </>}
        <input name="reason" aria-label="Reason for pulling back" required maxLength={300} placeholder="Reason for pulling back" className={s.input} />
        <button className={`${s.btn} ${s.danger} ${s.sm}`}>{b.issued_at ? "Confirm return and reopen" : "Pull back rigs"}</button>
      </form>
    </details>
  );

  return (
    <>
      {priority.length > 0 && (
        <div role="alert" className={`${s.alert} ${s.priorityNotice}`}>
          <div>
            <strong>FO reported — make rigs ready</strong>
            <div>First priority: {priority[0].fo_name} · {priority[0].rigs} rig{Number(priority[0].rigs) === 1 ? "" : "s"} · Reported {time(priority[0].reported_at)}</div>
          </div>
          <Link href={filtered ? "/qc-tracker?view=qc#prepare" : "#prepare"}>
            {filtered ? "Clear filters and view" : "View"} priority queue ({priority.length})
          </Link>
        </div>
      )}
      <div className={s.stats}>
        <div className={s.stat}><b>{total.stock}</b><span>Rigs in stock</span></div>
        <div className={s.stat}><b>{total.qc}</b><span>With QC / incoming pass</span></div>
        <div className={s.stat}><b>{total.rtd}</b><span>RTD rigs (repaired, ready to deploy)</span></div>
        <div className={s.stat}><b>{allRigs}</b><span>Total (in stock + with QC + RTD)</span></div>
        <div className={s.stat}><b>{neededToday}</b><span>Rigs still to prepare for today</span></div>
      </div>
      <details className={s.disclosure}>
        <summary>Rigs by city ({cities.length} {cities.length === 1 ? "city" : "cities"})</summary>
        <div className={s.tableWrap} style={{ marginTop: 8 }}>
          <table className={s.table}>
            <thead><tr><th>City</th><th>In stock</th><th>QC / incoming pass</th><th>RTD</th><th>Total</th><th>QC-passed / RTD free</th></tr></thead>
            <tbody>
              {!cities.length && <tr><td colSpan={6} className={s.muted}>No rigs in stock, with QC or RTD.</td></tr>}
              {cities.map(([c, n]) => (
                <tr key={c}><td><b>{c}</b></td><td>{n.stock}</td><td>{n.qc}</td><td>{n.rtd}</td><td><b>{n.stock + n.qc + n.rtd}</b></td><td>{n.free}</td></tr>
              ))}
              {cities.length > 1 && <tr><td><b>Total</b></td><td><b>{total.stock}</b></td><td><b>{total.qc}</b></td><td><b>{total.rtd}</b></td><td><b>{allRigs}</b></td><td><b>{free}</b></td></tr>}
            </tbody>
          </table>
        </div>
      </details>
      <details className={s.disclosure}>
        <summary>Show available rigs ({free})</summary>
        <p className={`${s.muted} ${s.small}`}>All cities · In stock only. Rigs already set aside are excluded.</p>
        {rigGroups(stock.available)}
      </details>
      <details className={s.disclosure}>
        <summary>Pending receipt ({waiting}) · not counted as available</summary>
        {rigGroups(stock.pending)}
        <p className={`${s.muted} ${s.small}`}>Unreserved rigs awaiting physical receipt confirmation.</p>
      </details>

      <FilterForm className={s.row}>
        <input type="hidden" name="view" value="qc" />
        <input name="q" defaultValue={one(sp.q) || ""} placeholder="IC number, FO name or phone" aria-label="IC number, FO name or phone number" className={s.input} style={{ flex: "1 1 260px", minWidth: 0, maxWidth: 300 }} />
        <select name="city" defaultValue={city} className={s.input} aria-label="City">
          <option value="">All cities</option>
          {cityNames.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <label className={s.small}>From <input type="date" name="from" defaultValue={from} className={s.input} aria-label="Reporting from" /></label>
        <label className={s.small}>To <input type="date" name="to" defaultValue={to} className={s.input} aria-label="Reporting to" /></label>
        <button className={`${s.btn} ${s.ghost} ${s.sm}`}>Show</button>
        {filtered && <Link href="/qc-tracker?view=qc" className={s.small}>Clear</Link>}
        <RefreshButton manualOnly />
      </FilterForm>

      <h2 id="prepare" className={`${s.secHead} ${s.queueHeading}`}>To prepare, reported FOs first ({toPrepare.length})</h2>
      <p className={`${s.muted} ${s.small}`}>Only Bangalore bookings come to QC. Bookings for other cities are prepared by the IM.</p>
      {!toPrepare.length && <p className={s.muted}>{filtered ? "Nothing to prepare for these filters." : "Nothing to prepare."}</p>}
      <div className={s.cardGrid}>
      {qcCards(toPrepare, (b, idx) => {
        const have = rigList(b);
        return (
          <div key={b.booking_id} className={`${s.tk} ${b.reported_at ? s.priorityTicket : ""}`}>
            {b.reported_at && <p className={s.alert}>FO reported — make rigs ready · {time(b.reported_at)}</p>}
            {head(b, idx)}
            <TicketDetails b={b} team="qc">
              <span><Chip b={b} now={now} /></span>
              <PrepareRigs b={b} team="qc">
                {head(b, idx)}
                <span><Chip b={b} now={now} /></span>
              </PrepareRigs>
              {have.length > 0 && pull(b)}
              {admin && <AdminCancel b={b} from="qc" />}
            </TicketDetails>
          </div>
        );
      })}
      </div>

      <h2 className={`${s.secHead} ${s.queueHeading}`}>Prepared rigs ({prepared.length}) · pull back rig</h2>
      <p className={`${s.muted} ${s.small}`}>Use Change rig allocation to replace rigs before issue. Until FO clear out, confirm physical return of all issued rigs to reopen preparation. Rigs sent back to QC or marked failed need fresh allocation.</p>
      {!prepared.length && <p className={s.muted}>No prepared bookings{filtered ? " for these filters" : " yet"}.</p>}
      <div className={s.cardGrid}>
      {qcCards(prepared, (b, idx) => (
        <div key={b.booking_id} className={`${s.tk} ${isOpen(b) && b.reported_at ? s.priorityTicket : ""}`}>
          {isOpen(b) && b.reported_at && <p className={s.alert}>FO reported · Ready for IM handover</p>}
          {head(b, idx)}
          <TicketDetails b={b} team="qc">
            <span><Chip b={b} now={now} /></span>
            <ChangeAllocation b={b} from="qc" />
            {admin && <AdminCancel b={b} from="qc" />}
            {((isOpen(b) && !b.issue_batch) || canReturnIssued(b)) && pull(b)}
          </TicketDetails>
        </div>
      ))}
      </div>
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
    .filter((b) => !q || b.fo_name.toLowerCase().includes(q) || (b.fo_phone ?? "").includes(q) || b.rig_ids.toLowerCase().includes(q));
  // Without a date, keep all unfinished tickets and today's completed tickets.
  const list = matches
    .filter((b) => day || isOpen(b) || (b.issued_at && !b.exit_at) || istDay(t(b.report_at)) === today)
    .sort(preparationOrder);
  // Completed tickets (cleared out or FO on leave) go in their own section below.
  const openList = list.filter((b) => !b.exit_at && !b.leave_at);
  const arriving = openList.filter(b => !b.issued_at);
  const clearOut = openList.filter(b => b.issued_at).sort((a, b) => t(a.issued_at) - t(b.issued_at));
  const issued = clearOut.find(b => b.booking_id === one(sp.ticket));
  const nextFo = arriving.find(b => isOpen(b) && b.reported_at);
  const doneList = list.filter((b) => b.exit_at || b.leave_at);
  const todays = matches.filter((b) => istDay(t(b.report_at)) === (day || today));
  const waiting = matches.filter((b) => b.reported_at && !b.issued_at && !b.leave_at).length;
  const st = trackerStats(todays, now);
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
        <ReturnHistory ticket={issued.booking_id} returnedAt={issued.returned_at} />
        {one(sp.ok)?.includes("receipt could not be scheduled") && <p className={s.alert}>The receipt could not be scheduled.</p>}
        <ClearOut b={issued} from="im" canConfirm={!!owner} />
      </IssuedTicket>}
      {nextFo && <div role="alert" className={`${s.alert} ${s.priorityNotice}`}>
        <div><strong>First priority: {nextFo.fo_name}</strong>Reported {time(nextFo.reported_at)} · {nextFo.ready_at ? "Ready for handover" : "Waiting for rigs"}</div>
        <a href="#im-queue">View first ticket</a>
      </div>}
      <div className={s.stats}>
        <div className={s.stat}><b>{todays.length}</b><span>FOs booked for {day || "today"}</span></div>
        <div className={s.stat}><b>{waiting}</b><span>FOs waiting now</span></div>
        <div className={s.stat}><b>{st.avgWait === null ? "—" : `${st.avgWait} min`}</b><span>Avg FO wait {day || "today"} (reported → issued)</span></div>
        <a className={s.stat} href="#im-clear-out"><b>{clearOut.length}</b><span>FO clear out ↓</span></a>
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
        { id: "im-queue", title: "FOs arriving · reported first", group: arriving,
          empty: filtered ? "No arriving FOs match these filters." : "No FOs arriving." },
        { id: "im-clear-out", title: "FO clear out", group: clearOut,
          empty: filtered ? "No FOs awaiting clear out match these filters." : "No FOs awaiting clear out." },
        { id: "im-completed", title: "Tickets completed", group: doneList,
          empty: filtered ? "No completed tickets match these filters." : "No completed tickets today." },
      ].map(({ id, title, group, empty }) => (
      <Fragment key={id}>
      <h2 id={id} className={`${s.secHead} ${s.queueHeading}`}>{title} ({group.length})</h2>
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
            <div id={`im-${b.booking_id}`} tabIndex={-1} key={b.booking_id} className={`${s.tk} ${isOpen(b) && b.reported_at ? s.priorityTicket : ""}`}>
              {isOpen(b) && b.reported_at && <p className={s.alert}>Priority · FO reported {time(b.reported_at)} · {verify ? "Verify recipient" : ready ? "Ready for handover" : "Waiting for rigs"}</p>}
              <div className={s.tkHead}>
                <b>{b.fo_name} · {n} rig{n === 1 ? "" : "s"}</b>
                {isLateFo(b) && <span className={`${s.chip} ${s.red}`}>Late FO</span>}
              </div>
              {businessOf(b) && <span className={s.tkLine} style={{overflowWrap:"anywhere"}}>Business: <b>{businessOf(b)}</b>{siteOf(b) && ` · ${siteOf(b)}`}</span>}
              <span className={s.tkLine}>Ops: <b>{b.created_by_name || "—"}</b> · Location: <b>{hubName.get(b.hub) ?? b.hub}</b></span>
              <span className={s.tkLine}>FO reporting {time(b.report_at)}{b.reported_at ? ` · reported ${time(b.reported_at)}` : ""}</span>
              <span className={s.tkLine}>IC numbers: <b>{needsQc(b) ? rigList(b).join(", ") || "not set aside yet" : "No rigs"}</b></span>
              {b.releasedAfterQc && <p className={s.alert}>QC changed for {b.releasedAfterQc}. A fresh allocation is required before handover.</p>}
              <HeldAccessories name={b.fo_name} items={held.get(b.booking_id)} />
              <TicketDetails b={b} team="im">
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
                {!ready && byIm(b) && !b.hand_at && isOpen(b) ? (
                  <PrepareRigs b={b} team="im">
                    <strong>{b.fo_name} · {n} rig{n === 1 ? "" : "s"}</strong>
                    {businessOf(b) && <span className={s.tkLine}>Business: <b>{businessOf(b)}</b></span>}
                    <span className={s.tkLine}>Ops: {b.created_by_name || "—"} · Location: {hubName.get(b.hub) ?? b.hub}</span>
                    <span className={s.tkLine}>Reporting: {time(b.report_at)}</span>
                    <span className={s.tkLine}>IC numbers: {rigList(b).join(", ") || "not set aside yet"}</span>
                    <span><Chip b={b} now={now} byIm /></span>
                  </PrepareRigs>
                ) : !ready ? (
                  <span className={`${s.muted} ${s.small}`}>Handover opens once QC marks the rigs ready.</span>
                ) : done ? (
                  <span className={`${s.muted} ${s.small}`}>Done</span>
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
                    {b.issued_at && <ClearOut b={b} from="im" canConfirm={!!owner} />}
                    {!b.hand_at && !b.handover_owner && !b.leave_at && stepBtn(b, "leave", "FO on leave", true, true)}
                  </>
                )}
                {byIm(b) && <ChangeAllocation b={b} from="im" />}
                {byIm(b) && needsQc(b) && rigList(b).length > 0 && isOpen(b) && !b.issue_batch && (
                  <details className={s.disclosure}>
                    <summary style={{ color: "var(--error-text)" }}>Pull back rigs</summary>
                    <form data-ticket-action="pullBack" action={pullBack} className={s.row} style={{ marginTop: 8 }}>
                      <input type="hidden" name="id" value={b.booking_id} />
                      <input type="hidden" name="from" value="im" />
                      <input name="reason" required maxLength={300} placeholder="Reason for pulling back" className={s.input} />
                      <button className={`${s.btn} ${s.danger} ${s.sm}`}>Pull back rigs</button>
                    </form>
                  </details>
                )}
                {admin && <AdminCancel b={b} from="im" />}
                {!admin && !b.exit_at && !b.cancel_at && ready && (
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
  const monthStart = `${today.slice(0, 8)}01`;
  const from = one(sp.from) || (one(sp.archive) === "auto" ? "" : monthStart);
  const to = one(sp.to) || today;
  const hub = one(sp.hub) || "";
  const q = one(sp.q) || "";
  const text = Object.fromEntries(RECORD_TEXT_FILTERS.map((k) => [k, (one(sp[k]) || "").slice(0, 100)])) as Record<(typeof RECORD_TEXT_FILTERS)[number], string>;
  const archive = one(sp.archive) === "auto";
  const shown = filterBookings(rows.filter(b => autoCancelled(b) === archive), { from, to, hub, q, ...text }).sort((a, b) => t(b.report_at) - t(a.report_at));
  const qs = new URLSearchParams({ from, to, ...(hub ? { hub } : {}), ...(q ? { q } : {}), ...Object.fromEntries(Object.entries(text).filter(([, v]) => v)) });
  qs.set("archive", archive ? "auto" : "regular");
  // Big numbers: finished cycles, FO wait (reported → issued), whole cycle (booked → clear out).
  const avg = (list: number[]) => (list.length ? Math.round(list.reduce((n, v) => n + v, 0) / list.length) : null);
  const span = (a: string, b: string) => (a && b ? (t(b) - t(a)) / 60_000 : NaN);
  const liveRecords = shown.filter(b => !b.cancel_at);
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
      <FilterForm className={s.card}>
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
        <div className={s.bigStat}><b>{avgWait === null ? "—" : `${avgWait} min`}</b><span>Avg FO wait (reported to issued)</span></div>
        <div className={s.bigStat}><b>{avgCycle === null ? "—" : `${avgCycle} min`}</b><span>Avg total cycle (booked to clear out)</span></div>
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
            {shown.slice(0, 300).map((b) => (
              <tr key={b.booking_id}>
                <td>
                  {archive ? (
                    <div style={{ minWidth: 200, whiteSpace: "normal" }}>
                      <b>Auto-cancelled · {time(b.cancel_at)}</b>
                      <div className={s.small}>By {b.cancel_by} · {b.cancel_reason}</div>
                      <div className={s.small}>Ticket: {b.booking_id}</div>
                    </div>
                  ) : isAdmin && !b.cancel_at && (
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
                <td>{rigList(b).join(", ") || "—"}<ReturnHistory ticket={b.booking_id} returnedAt={b.returned_at} /></td>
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
      {isAdmin && !archive && <form id="cancel-selected" action={cancelSelected} className={s.row}>
        {Object.entries({ from, to, hub, q }).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <span className={s.small}><b>Cancel selected:</b></span>
        <CancelFields />
        <ConfirmButton className={`${s.btn} ${s.danger} ${s.sm}`} message="Cancel every ticked booking, including any completed tickets? This cannot be undone. Issued assets and receipts will not be reversed.">Cancel selected</ConfirmButton>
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
      <td style={{ whiteSpace: "nowrap" }}>{r ? <>{r.roadMin} min{r.km !== undefined && <><br /><span className={`${s.muted} ${s.small}`}>{r.km} km</span></>}</> : "—"}</td>
      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r ? minutesText(r.totalMin) : "—"}</td>
      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{b.report_at ? IST_CLOCK.format(new Date(Date.parse(b.report_at))) : "—"}</td>
    </>
  );
}

/** Every team must wait for a separate IM confirmation after issue. */
function ClearOut({ b, from, canConfirm = false }: { b: QcBooking; from: "ops" | "im"; canConfirm?: boolean }) {
  if (b.exit_at) return <button type="button" className={s.tkBtn} disabled>FO cleared out ✓ {clock(b.exit_at)}{b.exit_by ? ` · ${b.exit_by}` : ""}</button>;
  if (!b.issued_at || b.cancel_at) return from === "im" ? <button type="button" className={s.tkBtn} disabled>FO clear out</button> : null;
  if (!b.confirmed_at) return <>
    {from === "im" && canConfirm ? (
      <ConfirmHandover id={b.booking_id} name={b.fo_name} foId={b.fo_id} batch={b.issue_batch} issuedAt={b.issued_at} />
    ) : <span className={s.small}>Waiting for IM to confirm assets handover.</span>}
    <button type="button" className={s.tkBtn} disabled>FO clear out</button>
  </>;
  return <>
    {from === "im" && <p className={s.muted}>Mark clear out only when the FO leaves.</p>}
    <form data-ticket-action="imStep" action={imStep}>
      <input type="hidden" name="id" value={b.booking_id} />
      <input type="hidden" name="step" value="exit" />
      <input type="hidden" name="from" value={from} />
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
    ["Set aside", b.prep_at, b.prep_by],
    ["Ready", b.ready_at, b.ready_by],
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
