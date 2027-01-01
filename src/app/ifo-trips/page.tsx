import DeliveryStops from './DeliveryStops';
import { routeLabel, itemText } from '@/lib/ifo-stops';
import { canRejectIfoPhoto } from "@/lib/ifo-trip";
import { reviewRole } from "@/lib/ifo-review";
import Link from "next/link";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { canAccessIfoRecords } from "@/lib/ifo-access";
import {
  MODE_LABEL,
  TRIP_ITEMS,
  canManageIfoTrips,
  canEditTrip,
  planKey,
  hoursText,
  ifoTurns,
  modeOf,
  timeText,
  totalOf,
  whereNow,
} from "@/lib/ifo-trip";
import { activeTripsForTurns, listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { getStore } from "@/lib/store";
import { formatIst, istTimestamp } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { Chip } from "../demo-rigs/chips";
import { addReturn, cancelTrip, createTrip, editTrip } from "./actions";
import { TripNote, TripNoteField } from "./TripNote";
import { historyPage, TripPages } from "./TripPages";
import TripFiles from "./TripFiles";
import ArrivalTime from "./ArrivalTime";
import WhenInputs from "./WhenInputs";
import ReturnMode from "./ReturnMode";
import { SHARED_CITY } from "@/lib/ifo-cities";
import { hubCities } from "./city";
import t from "./trip.module.css";

/**
 * IFO TRIPS (only the IFO desk logins in IFO_DESK_EMAILS, whatever their role): create a trip for an IFO with fixed item counts (the IFO can't change them), and see
 * every trip and where its IFO is now. Rules in lib/ifo-trip.ts.
 */
export default async function IfoTripsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole();
  const canReject = canRejectIfoPhoto(user);
  if (!canAccessIfoRecords(user)) redirect("/?denied=1");
  const manage = canManageIfoTrips(user) && !user.viewOnly;
  const sp = await searchParams;
  const [people, cities, trips, forTurns] = await Promise.all([getStore().list("people"), hubCities(), listTrips(), manage ? activeTripsForTurns() : []]);
  const history = historyPage(trips, one(sp.page));
  const pager = <TripPages page={history.page} pages={history.pages} href={page => {
    const query = new URLSearchParams({page: String(page)});
    if (one(sp.ifo)) query.set("ifo", one(sp.ifo));
    if (one(sp.edit)) query.set("edit", one(sp.edit));
    return `/ifo-trips?${query}#trips`;
  }} />;
  const roles = new Map(await Promise.all(history.rows.map(async tr => [tr.trip_id, await reviewRole(user, tr)] as const)));
  const ifos = people.filter((p) => p.role === "ifo" && p.active !== "false").sort((a, b) => a.name.localeCompare(b.name));
  const now = istTimestamp();
  const turns = ifoTurns(ifos, forTurns, Date.parse(now));
  const editId = one(sp.edit);
  const edit = editId ? trips.find((tr) => tr.trip_id === editId && canEditTrip(tr)) : undefined;
  const going = edit?.return_of ? trips.find((tr) => tr.trip_id === edit.return_of) : undefined;
  const picked = edit?.ifo_id ?? one(sp.ifo);
  const pickedId = ifos.some((p) => p.person_id === picked) ? picked! : "";
  const departure = edit?.from_city ?? "";
  const destination = edit?.stops?.[0]?.city ?? edit?.to_city ?? "";
  const today = now.slice(0, 10);
  // Going trips that already have a (not cancelled) return: no "Add return" button.
  const withReturn = new Set(trips.filter((x) => x.return_of && !x.cancel_at).map((x) => x.return_of));
  const ok = one(sp.ok);
  const error = one(sp.error) || (editId && !edit ? "This trip is unavailable or no longer editable." : "");

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>IFO trips</h1>
        <p className={styles.muted}>
          {manage ? "Create a trip and enter the items the IFO carries." : "Review photos and edit trips before they start."}{" "}
          <Link prefetch={false} href="/ifo-trips/arrivals">Open IFO arrivals</Link>
        </p>
        {ok && <p className={t.msgOk}>{ok}</p>}
        {error && <p className={t.msgErr}>{error}</p>}

        {manage && <>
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
                      <td>{x.last ? hoursText(Math.max(0, Date.parse(now) - Date.parse(x.last)) / 3_600_000) : "—"}</td>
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
                        <Link prefetch={false} className={t.light} href={`/ifo-trips?ifo=${encodeURIComponent(x.ifo_id)}#create`}>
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

        </>}
        {(manage || edit) && <>
        <h2 id="create" style={{ marginTop: 24 }}>{edit ? edit.return_of ? "Edit return trip" : "Edit trip" : "Create a trip"}</h2>
        <form key={edit ? `${edit.trip_id}:${planKey(edit)}` : pickedId} className={styles.card} action={edit ? editTrip.bind(null, edit.trip_id, planKey(edit)) : createTrip} style={{ marginTop: 8 }}>
          {edit && <p className={styles.muted}>
            <strong>{edit.ifo_name}</strong> · {edit.from_city} → {routeLabel(edit)}
            {edit.return_of ? " · The IFO and cities follow the going trip." : withReturn.has(edit.trip_id) ?
              " · Changes to the IFO and cities also update the return. Going by cab sets the return to cab. Edit return timing and counts separately." : ""}
          </p>}
          <div className={t.form}>
            <label className={t.label}>
              IFO
              {edit?.return_of && <input type="hidden" name="ifo" value={edit.ifo_id} />}
              <select disabled={!!edit?.return_of} className={t.input} name="ifo" required defaultValue={pickedId}>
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
              {edit?.return_of && <input type="hidden" name="from" value={edit.from_city} />}
              <select disabled={!!edit?.return_of} className={t.input} name="from" required defaultValue={cities.includes(departure) ? departure : ""}>
                <option value="" disabled>
                  Pick a city
                </option>
                {cities.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className={t.label}>
              {edit?.return_of ? "Going to (city)" : "First delivery hub"}
              {edit?.return_of && <input type="hidden" name="to" value={edit.to_city} />}
              <select disabled={!!edit?.return_of} className={t.input} name="to" required defaultValue={cities.includes(destination) ? destination : ""}>
                <option value="" disabled>
                  Pick a city
                </option>
                {cities.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <WhenInputs dateName="date" timeName="time" dateLabel="Travel date" timeLabel="Timing (leave the hub at)" required defaultDate={edit?.travel_date ?? today} defaultTime={edit?.travel_time} />
            <label className={t.label}>
              Travel by
              <select className={t.input} name="mode" defaultValue={edit ? modeOf(edit) : "flight"}>
                {going?.mode !== "cab" && <option value="flight">Flight (cab to airport, flight, cab to hub)</option>}
                <option value="cab">Cab only (hub to hub by road)</option>
              </select>
            </label>
          </div>
          {cities.includes(SHARED_CITY) && <p className={styles.muted}>
            Pune and Kolhapur is one shared trip. Either hub can confirm delivery once. For separate deliveries, choose the first city and use Add location.
          </p>}
          {ifos.length === 0 && <p className={t.warnNote}>No active IFOs in Manage people yet.</p>}
          <table className={styles.table} style={{ marginTop: 12, maxWidth: 420 }}>
            <thead>
              <tr>
                <th scope="col">{edit?.return_of ? "Item" : "Stop 1 · Item"}</th>
                <th scope="col">How many</th>
              </tr>
            </thead>
            <tbody>
              {TRIP_ITEMS.map(([k, l]) => (
                <tr key={k}>
                  <td>{l}</td>
                  <td>
                    <input className={`${t.input} ${t.num}`} type="number" name={`n_${k}`} defaultValue={(edit?.stops?.[0]?.items ?? edit?.items)?.[k]} min={0} max={999} step={1} placeholder="0" aria-label={l} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!edit?.return_of && <DeliveryStops cities={cities.filter(c=>c!==SHARED_CITY)} initial={edit?.stops?.slice(1)} />}
          <TripNoteField value={edit?.trip_note} />
          {!edit && <div className={t.returnBox}>
            <label className={t.returnTick}>
              <input type="checkbox" name="ret" /> Add the return trip (back to the starting hub)
            </label>
            <p className={styles.muted}>Return ticket not booked yet? Leave this unticked and use &ldquo;Add return&rdquo; on the trip in the list below later.</p>
            <p className={styles.muted}>Same steps as going: item photos, receipt, check-ins; the IM of the starting city counts the items.</p>
            <div className={t.form}>
              <WhenInputs dateName="ret_date" timeName="ret_time" dateLabel="Return date" timeLabel="Return timing (leave the hub at)" defaultDate={today} afterDate="date" afterTime="time" />
              <ReturnMode />
            </div>
            <table className={styles.table} style={{ marginTop: 10, maxWidth: 420 }}>
              <thead>
                <tr>
                  <th scope="col">Item coming back</th>
                  <th scope="col">How many</th>
                </tr>
              </thead>
              <tbody>
                {TRIP_ITEMS.map(([k, l]) => (
                  <tr key={k}>
                    <td>{l}</td>
                    <td>
                      <input className={`${t.input} ${t.num}`} type="number" name={`r_${k}`} min={0} max={999} step={1} placeholder="0" aria-label={`${l} coming back`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TripNoteField back />
            <p className={t.rule}>Leave all return counts empty to use the same items as going. Only saved when the box above is ticked.</p>
          </div>}
          <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
            <button className={t.primary} type="submit">
              {edit ? "Save changes" : "Create trip"}
            </button>
            {edit && <Link href="/ifo-trips#trips" className={t.light}>Discard changes</Link>}
          </div>
        </form>

        </>}
        <h2 id="trips" style={{ marginTop: 24 }}>All IFO trips ({trips.length})</h2>
        <a href="/api/ifo-trips" download className={t.light} style={{display:"inline-block",marginTop:8}}>Download Excel</a>
        <div className={styles.card} style={{ marginTop: 8 }}>
          <p className={styles.muted}>You can edit a trip until the first photo, receipt or check-in.</p>
          {pager}
          {trips.length === 0 ? (
            <p className={styles.muted}>No trips yet.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={`${styles.table} ${t.tripList}`}>
                <thead>
                  <tr>
                    <th scope="col">IFO</th>
                    <th scope="col">Route</th>
                    <th scope="col">Date</th>
                    <th scope="col">Departure</th>
                    <th scope="col">Arrival (IST)</th>
                    <th scope="col">By</th>
                    <th scope="col" className={styles.num}>Items</th>
                    <th scope="col">Where now</th>
                    <th scope="col">Created</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {history.rows.map((tr) => {
                    const w = whereNow(tr);
                    return (
                      <tr key={tr.trip_id}>
                        <td>
                          <strong>{tr.ifo_name}</strong>
                        </td>
                        <td>
                          {tr.from_city} → {routeLabel(tr)}
                          {!!tr.stops?.length && <details><summary>Items by hub</summary>
                            {tr.stops.map(stop=><p key={stop.city} style={{whiteSpace:'normal'}}><b>{stop.city}</b> · {itemText(stop.items)}</p>)}
                          </details>}
                          {tr.return_of && <span className={styles.muted}> · return</span>}
                          <TripNote note={tr.trip_note} />
                        </td>
                        <td className={t.travelDay}>{tr.travel_date}</td>
                        <td data-label="Departure">{timeText(tr.travel_time) || "—"}</td>
                        <td data-label="Arrival (IST)"><ArrivalTime trip={tr} /></td>
                        <td>{MODE_LABEL[modeOf(tr)]}</td>
                        <td className={styles.num} data-label="Items">{totalOf(tr.items)}</td>
                        <td>
                          <Chip tone={w.tone}>{w.text}</Chip>
                          <TripFiles tr={tr} role={roles.get(tr.trip_id)} canReject={canReject} />
                        </td>
                        <td data-label="Created">
                          {formatIst(tr.created_at)}
                          <span className={styles.muted}> · {tr.created_by}</span>
                        </td>
                        <td>
                          {canEditTrip(tr) && (
                            <Link prefetch={false} href={`/ifo-trips?edit=${encodeURIComponent(tr.trip_id)}&page=${history.page}#create`}
                              className={t.light} style={{ display: "inline-block", marginBottom: 6 }}
                              aria-label={`Edit trip for ${tr.ifo_name} on ${tr.travel_date}`}>Edit</Link>
                          )}
                          {manage && !tr.return_of && !tr.cancel_at && !withReturn.has(tr.trip_id) && (
                            <details className={t.addReturn}>
                              <summary className={t.light}>Add return</summary>
                              <form action={addReturn} className={t.addReturnForm}>
                                <input type="hidden" name="id" value={tr.trip_id} />
                                <input type="hidden" name="going_date" value={tr.travel_date} />
                                <input type="hidden" name="going_time" value={tr.travel_time} />
                                <strong>
                                  Return: {tr.to_city} → {tr.from_city}
                                </strong>
                                <WhenInputs dateName="ret_date" timeName="ret_time" dateLabel="Return date" timeLabel="Leave the hub at" required defaultDate={tr.travel_date > today ? tr.travel_date : today} afterDate="going_date" afterTime="going_time" />
                                <label className={t.label}>
                                  Return by
                                  {modeOf(tr) === "cab" ? (
                                    <select className={t.input} name="ret_mode" defaultValue="cab">
                                      <option value="cab">Cab only (going by cab)</option>
                                    </select>
                                  ) : (
                                    <select className={t.input} name="ret_mode" defaultValue="flight">
                                      <option value="flight">Flight</option>
                                      <option value="cab">Cab only</option>
                                    </select>
                                  )}
                                </label>
                                <span className={styles.muted}>Items coming back (blank = same as going)</span>
                                {TRIP_ITEMS.map(([k, l]) => (
                                  <label key={k} className={t.inlineCount}>
                                    {l}
                                    <input className={`${t.input} ${t.num}`} type="number" name={`r_${k}`} min={0} max={999} step={1} placeholder={String(tr.items?.[k as keyof typeof tr.items] ?? 0)} aria-label={`${l} coming back`} />
                                  </label>
                                ))}
                                <TripNoteField back />
                                <button className={t.primary} type="submit">
                                  Add return trip
                                </button>
                              </form>
                            </details>
                          )}
                          {manage && !tr.cancel_at && !tr.result && (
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
          {pager}
        </div>
      </main>
    </div>
  );
}
