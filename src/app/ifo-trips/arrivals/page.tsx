import { sameCity } from "@/lib/booking-sheet";
import { requireRole } from "@/lib/authz";
import { TRIP_ITEMS, mismatches, totalOf, whereNow, type IfoTrip } from "@/lib/ifo-trip";
import { listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { formatIst, istTimestamp } from "@/lib/time";
import BackLink from "../../BackLink";
import styles from "../../dashboard/dashboard.module.css";
import { Chip } from "../../demo-rigs/chips";
import { confirmArrival } from "../actions";
import { imCity } from "../city";
import t from "../trip.module.css";

const clock = (ts?: string) =>
  ts ? new Date(Date.parse(ts)).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";

/** When the IFO should reach the hub: the landed step's road ETA, else the airport step's landing time. */
function etaText(tr: IfoTrip): string {
  if (tr.checkins.arrived || tr.result || tr.cancel_at) return "—";
  if (tr.checkins.landed?.eta_at) return `~${clock(tr.checkins.landed.eta_at)}`;
  if (tr.checkins.airport?.eta_at) return `lands ~${clock(tr.checkins.airport.eta_at)}`;
  return "—";
}

/**
 * IFO ARRIVALS (IM; Admin sees every city): IFOs coming to the IM's hub city and where each one is now.
 * When an IFO has reached the hub, the IM counts each item and confirms "all correct" or "short" (with a note).
 */
export default async function ArrivalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole("im", "admin");
  const sp = await searchParams;
  const city = user.role === "im" ? await imCity(user.personId ?? "") : "";
  const all = (await listTrips()).filter((tr) => !tr.cancel_at && (user.role === "admin" || (!!city && sameCity(city, tr.to_city))));
  const month = istTimestamp().slice(0, 7);
  const onWay = all.filter((tr) => !tr.checkins.arrived && !tr.result);
  const toCheck = all.filter((tr) => tr.checkins.arrived && !tr.result);
  const done = all.filter((tr) => tr.result);
  const ok = one(sp.ok);
  const error = one(sp.error);

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>IFO arrivals{city ? `: ${city}` : ""}</h1>
        <p className={styles.muted}>
          {user.role === "admin" ? "IFOs travelling to every city." : "IFOs coming to your hub city."} When one reaches the hub,
          count the items and confirm.
        </p>
        {user.role === "im" && !city && <p className={t.msgErr}>Your login isn&apos;t linked to an IM with a hub in Manage people, so no city is known.</p>}
        {ok && <p className={t.msgOk}>{ok}</p>}
        {error && <p className={t.msgErr}>{error}</p>}

        <div className={styles.tiles}>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{onWay.length}</span>
            <span className={styles.tileLabel}>On the way</span>
          </div>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{toCheck.length}</span>
            <span className={styles.tileLabel}>Reached, to check</span>
          </div>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{done.filter((tr) => tr.received_at.startsWith(month)).length}</span>
            <span className={styles.tileLabel}>Confirmed this month</span>
          </div>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{done.filter((tr) => tr.result === "short").length}</span>
            <span className={styles.tileLabel}>Short / mismatch</span>
          </div>
        </div>

        {toCheck.map((tr) => (
          <form key={tr.trip_id} action={confirmArrival} className={styles.card} style={{ marginTop: 12 }}>
            <input type="hidden" name="id" value={tr.trip_id} />
            <h3 className={t.stepTitle}>
              Check items: {tr.ifo_name} ({tr.from_city} → {tr.to_city})
            </h3>
            <div className={t.shot}>
              {tr.checkins.arrived && (
                <a href={tr.checkins.arrived.photo} target="_blank" rel="noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img className={t.photo} src={tr.checkins.arrived.photo} alt="Photo at the hub" />
                </a>
              )}
              <span className={styles.muted}>
                Reached {formatIst(tr.checkins.arrived!.at)}
                {tr.receipt && (
                  <>
                    {" · "}
                    <a href={tr.receipt} target="_blank" rel="noreferrer">
                      receipt PDF
                    </a>
                  </>
                )}
              </span>
            </div>
            {tr.checkins.arrived?.note && <p className={t.warnNote}>{tr.checkins.arrived.note}</p>}
            <table className={styles.table} style={{ marginTop: 10, maxWidth: 480 }}>
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col" className={styles.num}>Sent</th>
                  <th scope="col">Received</th>
                </tr>
              </thead>
              <tbody>
                {TRIP_ITEMS.filter(([k]) => tr.items[k]).map(([k, l]) => (
                  <tr key={k}>
                    <td>{l}</td>
                    <td className={styles.num}>{tr.items[k]}</td>
                    <td>
                      <input className={`${t.input} ${t.num}`} type="number" name={`n_${k}`} min={0} max={999} required aria-label={`${l} received`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <label className={t.label} style={{ marginTop: 10 }}>
              Note (needed when something is short)
              <textarea className={t.textarea} name="note" maxLength={1000} />
            </label>
            <div style={{ marginTop: 10 }}>
              <button className={t.primary} type="submit">
                Confirm IFO reached
              </button>
            </div>
            <p className={t.rule}>If every count matches: &quot;Reached, all items correct&quot;. If not: &quot;Reached, short&quot;, and Admin can see it.</p>
          </form>
        ))}

        <div className={styles.card} style={{ marginTop: 12 }}>
          {all.length === 0 ? (
            <p className={styles.muted}>No IFO trips to this city yet.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">IFO</th>
                    <th scope="col">Route</th>
                    <th scope="col">Date</th>
                    <th scope="col">Where now</th>
                    <th scope="col">ETA to hub</th>
                    <th scope="col" className={styles.num}>Items</th>
                    <th scope="col">Checked</th>
                  </tr>
                </thead>
                <tbody>
                  {all.map((tr) => {
                    const w = whereNow(tr);
                    const off = tr.result ? mismatches(tr.items, tr.received) : [];
                    return (
                      <tr key={tr.trip_id}>
                        <td>
                          <strong>{tr.ifo_name}</strong>
                        </td>
                        <td>
                          {tr.from_city} → {tr.to_city}
                        </td>
                        <td>{tr.travel_date}</td>
                        <td>
                          <Chip tone={w.tone}>{w.text}</Chip>
                        </td>
                        <td>{etaText(tr)}</td>
                        <td className={styles.num}>{totalOf(tr.items)}</td>
                        <td>
                          {tr.result ? (
                            <>
                              {tr.received_by} · {formatIst(tr.received_at)}
                              {off.length > 0 && (
                                <span className={styles.muted} style={{ display: "block" }}>
                                  {off.map(([k, a, b]) => `${TRIP_ITEMS.find(([x]) => x === k)?.[1]}: ${b} of ${a}`).join(", ")}
                                  {tr.received_note ? ` · ${tr.received_note}` : ""}
                                </span>
                              )}
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
