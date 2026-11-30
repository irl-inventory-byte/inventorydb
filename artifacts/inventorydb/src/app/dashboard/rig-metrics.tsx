import Link from "next/link";
import Pager, { pageOf } from "../Pager";
import type { CSSProperties, ReactNode } from "react";
import { ROLE_LABELS } from "@/lib/labels";
import { istDate } from "@/lib/time";
import { RIG_STATE_LABELS, rigState } from "@/lib/rig-state";
import {
  fieldLeaderboard,
  longAtHardware,
  mostFailed,
  mostPassed,
  noHardwareFor,
  passRate,
  qcCountsByRig,
  qcLeaderboard,
  rankField,
  sanitizationList,
  topBy,
  type RigQcCount,
} from "@/lib/rig-metrics";
import type { AppUser, HardwareUpdate, Hub, Item, ItemEvent, Person, QcCheck } from "@/lib/schema";
import { n } from "./charts";
import styles from "./dashboard.module.css";

/** Thresholds used on the Rig dashboard. */
export const HARDWARE_STAY_DAYS = 2; // with the hardware team for more than this → listed
export const NO_HARDWARE_DAYS = 2; // no hardware-team event for more than this → listed
export const NO_ACTIVITY_DAYS = 2; // "Unknown" tile: rigs with no activity for more than this

const GREEN = "#15803D";
const RED = "#B42318";
const SCROLL: CSSProperties = { overflow: "auto", maxHeight: 440 };
const R: CSSProperties = { textAlign: "right" };

const rigLink = (id: string) => (
  <Link href={`/inventory/${encodeURIComponent(id)}`} className={styles.link}>
    {id}
  </Link>
);
const IST_DAY = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const dateOnly = (v: string) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? IST_DAY.format(new Date(t)) : "—";
};
const rigWord = (c: number) => `${n(c)} rig${c === 1 ? "" : "s"}`;

function Card({ title, note, label, children }: { title: string; note?: string; label?: string; children: ReactNode }) {
  return (
    <section className={styles.card} aria-label={label ?? title}>
      <div className={styles.sectionHead}>
        <h2>{title}</h2>
        {note && <span className={styles.muted}>{note}</span>}
      </div>
      {children}
    </section>
  );
}

function Leader({ label, who, value }: { label: string; who: string; value: string }) {
  return (
    <div className={styles.leader}>
      <span className={styles.leaderLabel}>{label}</span>
      <span className={styles.leaderName}>{who}</span>
      <span className={styles.leaderValue}>{value}</span>
    </div>
  );
}

type Params = Record<string, string | string[] | undefined>;
const RIG_PAGE_SIZE = 50; // rows per page for the long rig tables; only one page is sent to the browser

/** One page of `rows` plus its pager, kept under its own ?param= and #anchor. */
function paged<T>(rows: T[], params: Params, param: string, anchor: string) {
  const pg = pageOf(rows, params[param], RIG_PAGE_SIZE);
  const pager = (
    <Pager path="/dashboard" params={params} param={param} anchor={anchor} page={pg.page} pages={pg.pages} start={pg.start} shown={pg.rows.length} total={pg.total} />
  );
  return { ...pg, pager };
}

function RigQcTable({ rows: allRows, mode, params }: { rows: RigQcCount[]; mode: "fail" | "pass"; params: Params }) {
  const anchor = mode === "fail" ? "qc-failed" : "qc-passed";
  const pg = paged(allRows, params, mode === "fail" ? "qfpage" : "qppage", anchor);
  const rows = pg.rows;
  if (!rows.length) return <p className={styles.muted}>{mode === "fail" ? "No rig has failed QC yet." : "No rig has passed QC yet."}</p>;
  return (
    <div id={anchor} style={{ scrollMarginTop: 80 }}>
    {pg.pager}
    <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label={mode === "fail" ? "Most QC failed rigs" : "Most QC passed rigs"}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Rig</th>
            <th scope="col" style={R}>{mode === "fail" ? "Fails" : "Passes"}</th>
            <th scope="col" style={R}>{mode === "fail" ? "Passes" : "Fails"}</th>
            <th scope="col">Latest result</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, idx) => (
            <tr key={r.item_id}>
              <td>{pg.start + idx + 1}</td>
              <td>{rigLink(r.item_id)}</td>
              <td style={{ ...R, fontWeight: 700, color: mode === "fail" ? RED : GREEN }}>{n(mode === "fail" ? r.fail : r.pass)}</td>
              <td style={R}>{n(mode === "fail" ? r.pass : r.fail)}</td>
              <td>
                <span style={{ color: r.lastResult === "fail" ? RED : GREEN, fontWeight: 600 }}>{r.lastResult === "fail" ? "Fail" : "Pass"}</span>
                <span className={styles.muted}> · {dateOnly(r.lastAt)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </div>
  );
}

export function RigMetrics({
  items,
  events,
  people,
  users = [],
  hubs,
  qcChecks,
  hardwareUpdates,
  now,
  qcFrom = "",
  qcTo = "",
  qcKeep = {},
  san = "",
  sanKeep = {},
  params = {},
}: {
  items: Item[];
  events: ItemEvent[];
  people: Person[];
  users?: AppUser[]; // logins, to limit the QC team leaderboard to people whose role is actually QC
  hubs: Hub[];
  qcChecks: QcCheck[];
  hardwareUpdates: HardwareUpdate[];
  now: Date;
  qcFrom?: string; // "YYYY-MM-DD" (IST), filters QC counts / leaderboard below. Empty = no filter.
  qcTo?: string;
  qcKeep?: Record<string, string>; // other query params to preserve when the QC date filter is submitted
  san?: "" | "yes" | "no"; // Sanitization table filter: "" = all, otherwise narrows to that result
  sanKeep?: Record<string, string>; // other query params to preserve when the Sanitization filter is clicked
  params?: Params; // current dashboard search params, kept by the table pagers
}) {
  const rigs = items.filter((i) => i.item_type === "rig");
  const rigIds = new Set(rigs.map((i) => i.item_id));
  const rigChecks = qcChecks.filter((c) => rigIds.has(c.item_id));
  const rigEvents = events.filter((e) => rigIds.has(e.item_id));

  const personById = new Map(people.map((p) => [p.person_id, p]));
  const nameOf = (id: string) => personById.get(id)?.name || id || "—";
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const latestQc = new Map<string, string>();
  for (const c of rigChecks) latestQc.set(c.item_id, c.qc_status);

  // QC counts / leaderboard (1, 2, 3) only: scoped to qcFrom..qcTo (IST day of c.recorded_at) when set.
  const qcChecksInRange =
    qcFrom || qcTo
      ? rigChecks.filter((c) => {
          const t = Date.parse(c.recorded_at);
          if (!Number.isFinite(t)) return false;
          const day = istDate(new Date(t));
          return (!qcFrom || day >= qcFrom) && (!qcTo || day <= qcTo);
        })
      : rigChecks;

  // 1, 2
  const counts = qcCountsByRig(qcChecksInRange);
  const failed = mostFailed(counts);
  const passed = mostPassed(counts);

  // 3 (QC role only; anyone else who happened to record a check — e.g. an admin — is left out,
  // same idea as the FO/IFO filter on the field leaderboard below)
  const qcRoleByEmail = new Map(users.map((u) => [u.email.toLowerCase(), u.role]));
  const qcTeam = qcLeaderboard(qcChecksInRange, 2).filter((p) => qcRoleByEmail.get(p.key) === "qc");
  const mostDone = topBy(qcTeam, "rigs");
  const mostPass = topBy(qcTeam, "pass");
  const mostFail = topBy(qcTeam, "fail");

  // 4
  const atHardware = longAtHardware(rigs, rigEvents, hardwareUpdates, now, HARDWARE_STAY_DAYS);

  // 5 (FO and IFO only; anyone else on the list is left out)
  const field = rankField(
    fieldLeaderboard(rigs, rigEvents, rigChecks).filter((p) => {
      const role = personById.get(p.person_id)?.role;
      return role === "fo" || role === "ifo";
    }),
    nameOf,
  );

  // 6
  const noHardware = noHardwareFor(rigs, rigEvents, hardwareUpdates, people, now, NO_HARDWARE_DAYS);

  const fieldPg = paged(field, params, "flpage", "fo-leaderboard");
  const noHwPg = paged(noHardware, params, "nhpage", "no-hardware");

  // 7. Sanitization, per rig
  const sanitization = sanitizationList(rigs, hardwareUpdates);
  const sanitizedYes = sanitization.filter((r) => r.status === "Yes").length;
  const sanitizedNo = sanitization.filter((r) => r.status === "No").length;
  // "Not set" rigs never show in the table — only recorded (Yes/No) ones. Default is Yes + No together;
  // clicking a tile narrows to just that one.
  const sanitizationShown =
    san === "yes" ? sanitization.filter((r) => r.status === "Yes") : san === "no" ? sanitization.filter((r) => r.status === "No") : sanitization.filter((r) => r.status !== "Not set");
  const sanLink = (value: "" | "yes" | "no") =>
    `/dashboard?${new URLSearchParams({ ...sanKeep, ...(value && { san: value }) })}#sanitization`;


  return (
    <>
      {/* 7. SANITIZATION, PER RIG */}
      <Card title="Sanitization" note={`${rigWord(sanitization.length)} total`}>
        <div id="sanitization" className={styles.leaders}>
          <Link href={sanLink(san === "yes" ? "" : "yes")} style={{ textDecoration: "none", color: "inherit" }}>
            <Leader
              label={san === "yes" ? "Sanitized (Yes) ✓" : "Sanitized (Yes)"}
              who=""
              value={`${n(sanitizedYes)} rig${sanitizedYes === 1 ? "" : "s"}`}
            />
          </Link>
          <Link href={sanLink(san === "no" ? "" : "no")} style={{ textDecoration: "none", color: "inherit" }}>
            <Leader
              label={san === "no" ? "Not sanitized (No) ✓" : "Not sanitized (No)"}
              who=""
              value={`${n(sanitizedNo)} rig${sanitizedNo === 1 ? "" : "s"}`}
            />
          </Link>
        </div>
        {san && (
          <p className={styles.muted}>
            Showing {san === "yes" ? "sanitized" : "not sanitized"} rigs only. <Link href={sanLink("")}>Show all →</Link>
          </p>
        )}
        {(() => {
          const pg = paged(sanitizationShown, params, "sanpage", "sanitization-table");
          return sanitizationShown.length === 0 ? (
          <p className={styles.muted}>No rigs match.</p>
        ) : (
          <div id="sanitization-table" style={{ scrollMarginTop: 80 }}>
          {pg.pager}
          <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label="Sanitization by rig">
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Rig</th>
                  <th scope="col">Sanitized</th>
                  <th scope="col">Recorded by</th>
                  <th scope="col">Recorded</th>
                </tr>
              </thead>
              <tbody>
                {pg.rows.map((r, idx) => (
                  <tr key={r.item_id}>
                    <td>{pg.start + idx + 1}</td>
                    <td>{rigLink(r.item_id)}</td>
                    <td style={{ fontWeight: 600, color: r.status === "Yes" ? GREEN : r.status === "No" ? RED : undefined }}>{r.status}</td>
                    <td>{r.recordedBy || "—"}</td>
                    <td>{r.recordedAt ? dateOnly(r.recordedAt) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </div>
        );
        })()}
        <p className={styles.muted}>From each rig&apos;s latest Sanitization hardware update (Yes / No).</p>
      </Card>

      {/* 3. QC TEAM LEADERBOARD */}
      <Card title="QC team leaderboard" note="Pass and Fail recorded by each QC person">
        <form method="get" action="/dashboard#qc" className="qc-date-filters">
          {Object.entries(qcKeep).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <label>
            From
            <input type="date" name="qcfrom" defaultValue={qcFrom} max={qcTo || undefined} />
          </label>
          <label>
            To
            <input type="date" name="qcto" defaultValue={qcTo} min={qcFrom || undefined} />
          </label>
          <button type="submit">Show</button>
          {(qcFrom || qcTo) && (
            <Link href={`/dashboard?${new URLSearchParams(qcKeep)}#qc`} className={styles.muted}>
              Clear dates
            </Link>
          )}
        </form>
        <style>{`
.qc-date-filters{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;margin:2px 0 10px}
.qc-date-filters label{display:flex;gap:6px;align-items:center;font-size:.9rem;color:var(--text-secondary)}
.qc-date-filters input[type=date]{padding:6px 8px;border:1px solid var(--border);border-radius:8px;background:var(--surface-1);color:var(--text-primary);font:inherit}
.qc-date-filters button{padding:7px 16px;border-radius:8px;border:1px solid #1e293b;background:#1e293b;color:#fff;font:inherit;font-weight:600;cursor:pointer}
`}</style>
        {qcTeam.length === 0 ? (
          <p className={styles.muted}>{qcFrom || qcTo ? "No QC results recorded in this date range." : "No QC results recorded yet."}</p>
        ) : (
          <>
            <div className={styles.leaders}>
              <Leader label="Most rigs QC'd" who={mostDone?.name ?? "—"} value={mostDone ? rigWord(mostDone.rigs) : ""} />
              <Leader label="Most QC passes" who={mostPass?.name ?? "—"} value={mostPass ? `${n(mostPass.pass)} pass${mostPass.pass === 1 ? "" : "es"}` : ""} />
              <Leader label="Most QC fails" who={mostFail?.name ?? "—"} value={mostFail ? `${n(mostFail.fail)} fail${mostFail.fail === 1 ? "" : "s"}` : ""} />
            </div>
            <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label="QC team leaderboard table">
              <table className={styles.table} style={{ minWidth: 720 }}>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">QC person</th>
                    <th scope="col" style={R}>Rigs QC&apos;d</th>
                    <th scope="col" style={R}>Results</th>
                    <th scope="col" style={R}>Pass</th>
                    <th scope="col" style={R}>Fail</th>
                    <th scope="col" style={R}>Pass %</th>
                    <th scope="col" style={R}>Passed, then failed within 2 days</th>
                  </tr>
                </thead>
                <tbody>
                  {qcTeam.map((q, idx) => (
                    <tr key={q.key}>
                      <td>{idx + 1}</td>
                      <td>{q.name}</td>
                      <td style={{ ...R, fontWeight: 700 }}>{n(q.rigs)}</td>
                      <td style={R}>{n(q.checked)}</td>
                      <td style={{ ...R, color: GREEN, fontWeight: 600 }}>{n(q.pass)}</td>
                      <td style={{ ...R, color: RED, fontWeight: 600 }}>{n(q.fail)}</td>
                      <td style={R}>{q.checked ? `${Math.round((q.pass / q.checked) * 100)}%` : "—"}</td>
                      <td style={{ ...R, fontWeight: q.passFailedSoon ? 700 : 400, color: q.passFailedSoon ? RED : undefined }}>
                        {n(q.passFailedSoon)}
                        {q.pass > 0 && ` (${Math.round((q.passFailedSoon / q.pass) * 100)}% of passes)`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <p className={styles.muted}>
          Rigs QC&apos;d = different rigs the person recorded a Pass or Fail on. &quot;Passed, then failed within 2
          days&quot; = a rig this person passed that got a Fail within 48 hours of that pass.
        </p>
      </Card>

      {/* 1 + 2. MOST FAILED / MOST PASSED RIGS */}
      <div className={styles.chartRow}>
        <Card title="Most QC failed rigs" note={`${rigWord(failed.length)} with a Fail`}>
          <RigQcTable rows={failed} mode="fail" params={params} />
        </Card>
        <Card title="Most QC passed rigs" note={`${rigWord(passed.length)} with a Pass`}>
          <RigQcTable rows={passed} mode="pass" params={params} />
        </Card>
      </div>

      {/* 5. FO & IFO LEADERBOARD */}
      <Card title="FO & IFO leaderboard" note="Rig health after check-in: best first">
        {field.length === 0 ? (
          <p className={styles.muted}>No rigs have been checked out to an FO or IFO yet.</p>
        ) : (
          <>
          <div id="fo-leaderboard" style={{ scrollMarginTop: 80 }}>{fieldPg.pager}</div>
          <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label="FO and IFO leaderboard table">
            <table className={styles.table} style={{ minWidth: 860 }}>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Name</th>
                  <th scope="col">Role</th>
                  <th scope="col">City</th>
                  <th scope="col" style={R}>Rigs checked out</th>
                  <th scope="col" style={R}>Checked in</th>
                  <th scope="col" style={R}>QC pass after check-in</th>
                  <th scope="col" style={R}>QC fail after check-in</th>
                  <th scope="col" style={R}>Waiting for QC</th>
                  <th scope="col" style={R}>Pass rate</th>
                </tr>
              </thead>
              <tbody>
                {fieldPg.rows.map((p, idx) => {
                  const person = personById.get(p.person_id);
                  const rate = passRate(p);
                  return (
                    <tr key={p.person_id}>
                      <td>{fieldPg.start + idx + 1}</td>
                      <td>{nameOf(p.person_id)}</td>
                      <td>{person ? ROLE_LABELS[person.role] : "—"}</td>
                      <td>{person?.hub ? (hubCity.get(person.hub) ?? person.hub) : "—"}</td>
                      <td style={R}>{n(p.checkouts)}</td>
                      <td style={R}>{n(p.returned)}</td>
                      <td style={{ ...R, color: GREEN, fontWeight: 600 }}>{n(p.qcPass)}</td>
                      <td style={{ ...R, color: p.qcFail ? RED : undefined, fontWeight: 600 }}>{n(p.qcFail)}</td>
                      <td style={R}>{n(p.awaitingQc)}</td>
                      <td style={{ ...R, fontWeight: 700, color: rate === null ? undefined : rate >= 80 ? GREEN : rate < 50 ? RED : undefined }}>
                        {rate === null ? "—" : `${rate}%`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
        <p className={styles.muted}>
          When an FO or IFO checks a rig back in, the next QC result on that rig counts for them. Pass rate = QC pass ÷
          (pass + fail) after check-in. Top of the list = healthiest rigs back from the field.
        </p>
      </Card>

      {/* 4 + 6. HARDWARE */}
      <div className={styles.chartRow}>
        <Card title={`With hardware team > ${HARDWARE_STAY_DAYS} days`} note={rigWord(atHardware.length)}>
          {atHardware.length === 0 ? (
            <p className={styles.muted}>No rig has been with the hardware team for more than {HARDWARE_STAY_DAYS} days.</p>
          ) : (
            <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label="Rigs with the hardware team for a long time">
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">Hardware person</th>
                    <th scope="col">Received</th>
                    <th scope="col" style={R}>Days</th>
                    <th scope="col" style={R}>Updates</th>
                  </tr>
                </thead>
                <tbody>
                  {atHardware.map((r) => (
                    <tr key={r.item_id}>
                      <td>{rigLink(r.item_id)}</td>
                      <td>{nameOf(r.holder)}</td>
                      <td>{dateOnly(r.since)}</td>
                      <td style={{ ...R, fontWeight: 700, color: RED }}>{n(r.days)}</td>
                      <td style={R}>{n(r.updates)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className={styles.muted}>Counted from when the hardware team received the rig. Updates = hardware updates recorded since then.</p>
        </Card>

        <Card title={`No hardware check > ${NO_HARDWARE_DAYS} days`} note={rigWord(noHardware.length)}>
          {noHardware.length === 0 ? (
            <p className={styles.muted}>Every rig in use had a hardware-team event in the last {NO_HARDWARE_DAYS} days.</p>
          ) : (
            <>
            <div id="no-hardware" style={{ scrollMarginTop: 80 }}>{noHwPg.pager}</div>
            <div className={styles.tableScroll} style={SCROLL} tabIndex={0} role="region" aria-label="Rigs with no hardware check for a long time">
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">Where now</th>
                    <th scope="col">Last hardware</th>
                    <th scope="col" style={R}>Days</th>
                  </tr>
                </thead>
                <tbody>
                  {noHwPg.rows.map((r) => (
                    <tr key={r.item_id}>
                      <td>{rigLink(r.item_id)}</td>
                      <td>
                        {RIG_STATE_LABELS[rigState(r.status, latestQc.get(r.item_id))]}
                        {r.holder && <div className={styles.muted} style={{ fontSize: "0.8rem" }}>{nameOf(r.holder)}</div>}
                      </td>
                      <td>{r.lastHardware ? dateOnly(r.lastHardware) : "Never"}</td>
                      <td style={{ ...R, fontWeight: 700, color: r.days > 10 ? RED : undefined }}>{n(r.days)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
          <p className={styles.muted}>
            No hardware-team event (sent to, received by or back from hardware, or a hardware update) for more than{" "}
            {NO_HARDWARE_DAYS} days. A rig that never went to hardware counts from when it was added. Consider bringing
            these back for a health check. Rigs over 10 days are in red.
          </p>
        </Card>
      </div>

    </>
  );
}