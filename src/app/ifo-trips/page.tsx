import Link from "next/link";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { TRIP_ITEMS, canManageIfoTrips, hoursText, ifoTurns, timeText, totalOf, whereNow } from "@/lib/ifo-trip";
import { activeTripsForTurns, listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { getStore } from "@/lib/store";
import { formatIst, istTimestamp } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { Chip } from "../demo-rigs/chips";
import { cancelTrip, createTrip } from "./actions";
import { hubCities } from "./city";
import t from "./trip.module.css";

/**
 * IFO TRIPS (only the IFO desk logins in IFO_DESK_EMAILS, whatever their role): create a trip for an IFO with fixed item counts (the IFO can't change them), and see
 * every trip and where its IFO is now. Rules in lib/ifo-trip.ts.
 */
export default async function IfoTripsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole();
  if (!canManageIfoTrips(user)) redirect("/?denied=1");
  const sp = await searchParams;
  const [people, cities, trips, forTurns] = await Promise.all([getStore().list("people"), hubCities(), listTrips(), activeTripsForTurns()]);
  const ifos = people.filter((p) => p.role === "ifo" && p.active !== "false").sort((a, b) => a.name.localeCompare(b.name));
  const turns = ifoTurns(ifos, forTurns, Date.now());
  const picked = one(sp.ifo);
  const pickedId = ifos.some((p) => p.person_id === picked) ? picked! : "";
  const today = istTimestamp().slice(0, 10);
  const ok = one(sp.ok);
  const error = one(sp.error);

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>IFO trips</h1>
        <p className={styles.muted}>
          Create a trip and enter the items the IFO carries. The IFO can only view the list. The IM of the city they go
          to counts the items on arrival. <Link href="/ifo-trips/arrivals">Open IFO arrivals</Link>
        </p>
        {ok && <p className={t.msgOk}>{ok}</p>}
        {error && <p className={t.msgErr}>{error}</p>}

        <h2 style={{ marginTop: 16 }}>Who to send next</h2>
        <p className={styles.muted}>
          From trips made here (cancelled ones left out). Free IFOs who waited longest are at the top; IFOs on a trip or
          already given one are at the bottom.
        </p>
        <div className={styles.card} style={{ marginTop: 8 }}>
          {turns.length === 0 ? (
            <p className={styles.muted}>No active IFOs in Manage people yet.</p>
          ) : (
            <div className={styles.tableScroll} style={{ maxHeight: 420, overflowY: "auto" }} data-who-next>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">IFO</th>
                    <th scope="col">Last travelled</th>
                    <th scope="col">Not travelled for</th>
                    <th scope="col" className={styles.num}>Trips</th>
                    <th scope="col" className={styles.num}>This month</th>
                    <th scope="col">Now</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {turns.map((x) => (
                    <tr key={x.ifo_id} style={x.now === "free" ? undefined : { opacity: 0.55 }}>
                      <td>
                        <strong>{x.name}</strong>
                      </td>
                      <td>{x.last ? formatIst(x.last) : "Never"}</td>
                      <td>{x.hours === undefined ? "—" : hoursText(x.hours)}</td>
                      <td className={styles.num}>{x.trips}</td>
                      <td className={styles.num}>{x.monthTrips}</td>
                      <td>
                        {x.now === "on_trip" ? (
                          <Chip tone="amber">On a trip</Chip>
                        ) : x.now === "assigned" ? (
                          <Chip tone="grey">Trip on {formatIst(x.nextAt)}</Chip>
                        ) : (
                          <Chip tone="green">Free</Chip>
                        )}
                      </td>
                      <td>
                        <Link className={t.light} href={`/ifo-trips?ifo=${encodeURIComponent(x.ifo_id)}#create`}>
                          Pick
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <h2 id="create" style={{ marginTop: 24 }}>Create a trip</h2>
        <form key={pickedId} className={styles.card} action={createTrip} style={{ marginTop: 8 }}>
          <div className={t.form}>
            <label className={t.label}>
              IFO
              <select className={t.input} name="ifo" required defaultValue={pickedId}>
                <option value="" disabled>
                  Pick the IFO
                </option>
                {ifos.map((p) => (
                  <option key={p.person_id} value={p.person_id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className={t.label}>
              From (hub city)
              <select className={t.input} name="from" required defaultValue={cities.find((c) => /bang|beng/i.test(c)) ?? ""}>
                <option value="" disabled>
                  Pick a city
                </option>
                {cities.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className={t.label}>
              Going to (city)
              <select className={t.input} name="to" required defaultValue="">
                <option value="" disabled>
                  Pick a city
                </option>
                {cities.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className={t.label}>
              Travel date
              <input className={t.input} type="date" name="date" required defaultValue={today} />
            </label>
            <label className={t.label}>
              Timing (leave the hub at)
              <input className={t.input} type="time" name="time" required />
            </label>
          </div>
          {ifos.length === 0 && <p className={t.warnNote}>No active IFOs in Manage people yet.</p>}
          <table className={styles.table} style={{ marginTop: 12, maxWidth: 420 }}>
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">How many</th>
              </tr>
            </thead>
            <tbody>
              {TRIP_ITEMS.map(([k, l]) => (
                <tr key={k}>
                  <td>{l}</td>
                  <td>
                    <input className={`${t.input} ${t.num}`} type="number" name={`n_${k}`} min={0} max={999} step={1} placeholder="0" aria-label={l} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 12 }}>
            <button className={t.primary} type="submit">
              Create trip
            </button>
          </div>
        </form>

        <h2 style={{ marginTop: 24 }}>All IFO trips ({trips.length})</h2>
        <div className={styles.card} style={{ marginTop: 8 }}>
          {trips.length === 0 ? (
            <p className={styles.muted}>No trips yet.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">IFO</th>
                    <th scope="col">Route</th>
                    <th scope="col">Date</th>
                    <th scope="col">Timing</th>
                    <th scope="col" className={styles.num}>Items</th>
                    <th scope="col">Where now</th>
                    <th scope="col">Created</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {trips.map((tr) => {
                    const w = whereNow(tr);
                    return (
                      <tr key={tr.trip_id}>
                        <td>
                          <strong>{tr.ifo_name}</strong>
                        </td>
                        <td>
                          {tr.from_city} → {tr.to_city}
                        </td>
                        <td>{tr.travel_date}</td>
                        <td>{timeText(tr.travel_time) || "—"}</td>
                        <td className={styles.num}>{totalOf(tr.items)}</td>
                        <td>
                          <Chip tone={w.tone}>{w.text}</Chip>
                        </td>
                        <td>
                          {formatIst(tr.created_at)}
                          <span className={styles.muted}> · {tr.created_by}</span>
                        </td>
                        <td>
                          {!tr.cancel_at && !tr.result && (
                            <form action={cancelTrip}>
                              <input type="hidden" name="id" value={tr.trip_id} />
                              <button className={t.light} type="submit">
                                Cancel
                              </button>
                            </form>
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
