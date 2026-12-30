"use client";

import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { Icon, type IconName } from "../dashboard/icons";
import { formatIst } from "@/lib/time";
import { durationMinutes } from "@/lib/duration";
import type { Overview, MetricKey, Status } from "./analytics-overview";
import s from "./tracker.module.css";
import summary from "./ticket-summary.module.css";

type Row = Overview["tickets"][number];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayMonth = (d: string) => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
const fullDate = (d: string) => `${dayMonth(d)} ${d.slice(0, 4)}`;
const rangeText = (from: string, to: string) =>
  from === to
    ? fullDate(from)
    : `${from.slice(0, 4) === to.slice(0, 4) ? dayMonth(from) : fullDate(from)} to ${fullDate(to)}`;
function metrics(
  noShowHours: number,
): { key: MetricKey; label: string; description: string; icon: IconName; tone: string; upIsGood: boolean }[] {
  return [
    {
      key: "completed",
      label: "Completed",
      description: "FO clear out confirmed",
      icon: "check",
      tone: summary.completed,
      upIsGood: true,
    },
    {
      key: "no_show",
      label: "No-shows",
      description: `Not reported after ${noShowHours} hours`,
      icon: "user",
      tone: summary.absent,
      upIsGood: false,
    },
    {
      key: "cancelled",
      label: "Cancelled",
      description: "Includes auto-cancellations",
      icon: "archive",
      tone: summary.cancelled,
      upIsGood: false,
    },
    {
      key: "late",
      label: "Late tickets",
      description: "Late booking or FO arrival",
      icon: "clock",
      tone: summary.late,
      upIsGood: false,
    },
  ];
}
const matching = (rows: Row[], key: MetricKey) => rows.filter((r) => (key === "late" ? r.late : r.status === key));
const baseCount = (counts: Overview["current"], key: MetricKey) =>
  key === "late" ? counts.total - counts.cancelled : counts.total;
const share = (part: number, whole: number) => (whole ? (part / whole) * 100 : null);

const number = new Intl.NumberFormat("en-IN");
const pct = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);
const ticketWord = (n: number) => (n === 1 ? "ticket" : "tickets");

export default function TicketSummary({ overview }: { overview: Overview }) {
  const [openMetric, setOpenMetric] = useState<MetricKey | null>(null);
  const { tickets: rows, scope, preset, previous, cutoff, location } = overview;
  const presetLabel = { today: "Today", week: "7 days", month: "This month", custom: "Custom range" }[preset];
  return (
    <section className={`${summary.overview} ${summary.root}`} aria-labelledby="ticket-summary">
      <header className={summary.heading}>
        <h2 id="ticket-summary">Ticket summary</h2>
        <strong>
          {number.format(rows.length)} {ticketWord(rows.length)}
        </strong>
        <span>By scheduled FO reporting date (IST)</span>
      </header>
      <div className={summary.context}>
        <p>
          <b>{presetLabel}</b> · {rangeText(overview.from, overview.to)} · {scope}
        </p>
        <p>
          Compared with {rangeText(previous.from, previous.to)}
          {cutoff && `, up to ${cutoff.split(", ").pop()}`}
        </p>
      </div>

      {rows.length === 0 ? (
        <div className={`${s.card} ${summary.empty}`}>
          <Icon name="inbox" size={26} />
          <h3>No tickets match these filters</h3>
          <p>Try a longer period, another location, or a different FO name.</p>
          <Link className={s.btn} href="/qc-tracker?view=analytics">
            Reset filters
          </Link>
        </div>
      ) : (
        <>
          <Tiles overview={overview} onOpen={setOpenMetric} />
          <Breakdown overview={overview} />
          <CityRanking cities={overview.cities} hub={location} />
        </>
      )}

      {openMetric && (
        <TicketDialog
          metric={openMetric}
          overview={overview}
          context={`${rangeText(overview.from, overview.to)} · ${scope}`}
          onClose={() => setOpenMetric(null)}
        />
      )}
    </section>
  );
}

/* ---------- Summary ---------- */
function Change({
  now,
  before,
  upIsGood,
  versus,
}: {
  now: number | null;
  before: number | null;
  upIsGood: boolean;
  versus?: string;
}) {
  if (now === null || before === null) return <span className={summary.change}>Nothing to compare</span>;
  const diff = Math.round((now - before) * 10) / 10;
  if (diff === 0) return <span className={summary.change}>No change{versus && ` vs ${versus}`}</span>;
  const good = diff > 0 === upIsGood;
  return (
    <span className={`${summary.change} ${good ? summary.good : summary.worse}`}>
      <svg className={summary.arrow} width="10" height="10" viewBox="0 0 10 10" aria-hidden focusable="false">
        <path d={diff > 0 ? "M5 1.5 9 8H1Z" : "M5 8.5 1 2h8Z"} fill="currentColor" />
      </svg>
      {diff > 0 ? "Up" : "Down"} {Math.abs(diff).toFixed(1)} pts{versus && ` vs ${versus}`}
    </span>
  );
}

function Tiles({ overview, onOpen }: { overview: Overview; onOpen: (k: MetricKey) => void }) {
  const { current, prior, preset } = overview;
  const { open, leave } = current;
  const versus =
    preset === "today"
      ? "yesterday"
      : preset === "month"
        ? "last month"
        : preset === "week"
          ? "previous 7 days"
          : "previous period";
  return (
    <>
      <div className={summary.metrics}>
        {metrics(overview.noShowHours).map((m) => {
          const count = current[m.key];
          const base = baseCount(current, m.key);
          const was = prior[m.key];
          const wasBase = baseCount(prior, m.key);
          const unit = m.key === "late" ? "not cancelled" : ticketWord(base);
          return (
            <div key={m.key} className={`${m.tone} ${summary.tile}`}>
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={(e) => {
                  e.currentTarget.focus();
                  onOpen(m.key);
                }}
              >
                <span className={summary.label}>
                  <Icon name={m.icon} size={18} />
                  {m.label}
                  <span className={summary.view}>View</span>
                </span>
                <span className={summary.value}>
                  <b>{number.format(count)}</b>
                  <strong>{pct(share(count, base))}</strong>
                </span>
                <span className={summary.base}>
                  of {number.format(base)} {unit}
                </span>
                <span className={summary.desc}>{m.description}</span>
                <span className={summary.compare}>
                  <Change
                    now={share(count, base)}
                    before={share(was, wasBase)}
                    upIsGood={m.upIsGood}
                    versus={versus}
                  />
                  {wasBase > 0 && (
                    <span>
                      Was {pct(share(was, wasBase))} ({number.format(was)} of {number.format(wasBase)})
                    </span>
                  )}
                </span>
              </button>
            </div>
          );
        })}
      </div>
      <p className={summary.foot}>
        {open > 0 && (
          <>
            <b>{number.format(open)} still open</b>.{" "}
          </>
        )}
        {leave > 0 && (
          <>
            <b>{number.format(leave)} on leave</b>.{" "}
          </>
        )}
        Late tickets are also counted under their own status. Cancelled tickets are never counted as late.
      </p>
    </>
  );
}

function Breakdown({ overview }: { overview: Overview }) {
  const { late, lateBooking, lateFo, both } = overview.current;
  const items = [
    ["Late bookings", lateBooking],
    [`FO arrivals over ${overview.grace} min late`, lateFo],
    ["Both late", both],
  ] as const;
  return (
    <div className={summary.breakdown}>
      <div>
        <h3>Late ticket breakdown</h3>
        <p>
          {late ? `% of ${number.format(late)} late ${ticketWord(late)}. ` : "No late tickets in this period. "}
          Each ticket counts once, even if both were late.
        </p>
      </div>
      <dl>
        {items.map(([label, n]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {number.format(n)}
              {late > 0 && <small className={summary.small}>{pct(share(n, late))}</small>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function CityRanking({ cities, hub }: { cities: Overview["cities"]; hub: string }) {
  return (
    <section className={summary.cities} aria-labelledby="qcp-cities">
      <header>
        <h3 id="qcp-cities">City performance</h3>
        <p>
          {hub
            ? `Showing ${hub} only. Choose All locations to rank cities.`
            : "Ranked by completion rate: completed out of all tickets in the city."}
        </p>
      </header>
      <table>
        <thead>
          <tr>
            {!hub && <th scope="col">Rank</th>}
            <th scope="col">City</th>
            <th scope="col">Completion rate</th>
            <th scope="col">Completed</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>
          {cities.map((c) => (
            <tr key={c.name}>
              {!hub && (
                <td className={summary.rank}>
                  {c.value === null ? "–" : cities.findIndex((o) => o.value === c.value) + 1}
                </td>
              )}
              <th scope="row">{c.name}</th>
              <td className={summary.rate}>
                <span className={summary.bar} aria-hidden>
                  <i style={{ transform: `scaleX(${(c.value ?? 0) / 100})` }} />
                </span>
                <b>{c.value === null ? "No tickets" : pct(c.value)}</b>
              </td>
              <td className={summary.count}>
                {number.format(c.done)} of {number.format(c.total)}
              </td>
              <td className={summary.delta}>
                <Change now={c.value} before={c.before} upIsGood />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/* ---------- Matching tickets ---------- */
const PAGE_SIZE = 40;
const STATUS: Record<Status, { label: string; chip: string }> = {
  completed: { label: "Completed", chip: s.green },
  no_show: { label: "No-show", chip: summary.purple },
  cancelled: { label: "Cancelled", chip: s.red },
  leave: { label: "On leave", chip: s.grey },
  open: { label: "Still open", chip: s.blue },
};

function TicketDialog({
  metric,
  overview,
  context,
  onClose,
}: {
  metric: MetricKey;
  overview: Overview;
  context: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const rows = overview.tickets;
  const info = metrics(overview.noShowHours).find((m) => m.key === metric)!;
  const list = useMemo(
    () => matching(rows, metric).sort((a, b) => Date.parse(b.sched) - Date.parse(a.sched)),
    [rows, metric],
  );
  const base = baseCount(overview.current, metric);
  const shown = list.slice(0, limit);

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    if (dialog && !dialog.open) dialog.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      dialog?.close();
      opener?.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={summary.dialog}
      aria-labelledby="qcp-dialog-title"
      aria-describedby="qcp-dialog-context"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e: MouseEvent<HTMLDialogElement>) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={summary.panel}>
        <header>
          <div>
            <h2 id="qcp-dialog-title">{info.label}</h2>
            <p>
              <b>{number.format(list.length)}</b> of {number.format(base)}{" "}
              {metric === "late" ? "tickets not cancelled" : ticketWord(base)} · {pct(share(list.length, base))}
            </p>
            <p id="qcp-dialog-context">{context}</p>
          </div>
          <button type="button" className={`${s.btn} ${s.ghost}`} onClick={onClose}>
            Close
          </button>
        </header>
        <div className={summary.scroll} tabIndex={0} role="region" aria-label={`${info.label} list`}>
          {list.length === 0 ? (
            <p className={summary.none}>No tickets here for this period and these filters.</p>
          ) : (
            <ul>
              {shown.map((t) => (
                <li key={t.id}>
                  <div className={summary.line}>
                    <b>{t.fo}</b>
                    <span className={summary.chips}>
                      <span className={`${s.chip} ${STATUS[t.status].chip}`}>{STATUS[t.status].label}</span>
                      {t.lateBooking && <span className={`${s.chip} ${s.amber}`}>Booked late</span>}
                      {t.lateFo && (
                        <span className={`${s.chip} ${s.amber}`}>FO {durationMinutes(t.foDelay)} late</span>
                      )}
                    </span>
                  </div>
                  <div className={summary.meta}>
                    <span>{t.id}</span>
                    <span>{t.phone}</span>
                    <span>{t.hub}</span>
                    <span>Ops: {t.ops}</span>
                    <span>
                      {t.rigs} {t.rigs === 1 ? "rig" : "rigs"}
                    </span>
                  </div>
                  <div className={summary.meta}>
                    <span>Scheduled {formatIst(t.sched)}</span>
                    {t.arrivedAt && <span>Reported {formatIst(t.arrivedAt)}</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {list.length > PAGE_SIZE && (
            <div className={summary.more}>
              <span role="status">
                Showing {number.format(shown.length)} of {number.format(list.length)}
              </span>
              {shown.length < list.length && (
                <button
                  type="button"
                  className={`${s.btn} ${s.ghost}`}
                  onClick={() => setLimit((n) => n + PAGE_SIZE)}
                >
                  Show more
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
