import { deliveries, hubPhotos } from '@/lib/ifo-stops';
import PhotoReview from "../PhotoReview";
import { canRejectIfoPhoto } from "@/lib/ifo-trip";
import { reviewRole } from "@/lib/ifo-review";
import PhotoLocationLink from "../PhotoLocationLink";
import type { PhotoLocation, PhotoReviews } from "@/lib/ifo-trip";
import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import { destinationMatches, includesHub } from "@/lib/ifo-cities";
import { requireRole } from "@/lib/authz";
import { redirect } from "next/navigation";
import { allArrivalCities, canAccessIfoRecords, travelIfoTile } from "@/lib/ifo-access";
import { MODE_LABEL, PHOTO_STEPS, STEP_LABEL, TRIP_ITEMS, isOtherKey, labelOf, mismatches, modeOf, receiptsOf, totalOf, whereNow, type IfoTrip, type TripItem } from "@/lib/ifo-trip";
import { listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { formatIst, istTimestamp } from "@/lib/time";
import BackLink from "../../BackLink";
import styles from "../../dashboard/dashboard.module.css";
import { Chip } from "../../demo-rigs/chips";
import { returnOptions } from "../return-options";
import { confirmArrival, createImReturn } from "../actions";
import { hubCities, imCity } from "../city";
import t from "../trip.module.css";
import { TripNote } from "../TripNote";
import { historyPage, TripPages } from "../TripPages";
import TripFiles from "../TripFiles";

const clock = (ts?: string) =>
  ts ? new Date(Date.parse(ts)).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";

/** When the IFO should reach the hub: the landed step's road ETA, else the airport step's landing time. */
function etaText(tr: IfoTrip): string {
  if (tr.checkins.arrived || tr.result || tr.cancel_at) return "—";
  if (tr.inbound) return tr.inbound.hubEta ? `~${clock(tr.inbound.hubEta)}` : "—";
  if (tr.checkins.landed?.eta_at) return `~${clock(tr.checkins.landed.eta_at)}`;
  if (tr.checkins.airport?.eta_at) return `lands ~${clock(tr.checkins.airport.eta_at)}`;
  if (modeOf(tr) === "cab" && tr.checkins.left_hub?.eta_at) return `~${clock(tr.checkins.left_hub.eta_at)}`;
  return "—";
}

/**
 * IFO ARRIVALS (IM; Admin sees every city): IFOs coming to the IM's hub city and where each one is now.
 * When an IFO has reached the hub, the IM counts each item and confirms "all correct" or "short" (with a note).
 */
export default async function ArrivalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole();
  const canReject = canRejectIfoPhoto(user);
  const canCheckAll = allArrivalCities(user);
  const readOnly = !canCheckAll && user.role !== "im";
  if (readOnly && !travelIfoTile(user, "/ifo-trips/arrivals")) redirect("/?denied=1");
  const allCities = canCheckAll || readOnly;
  const sp = await searchParams;
  const canReturn = user.role === "im" && !user.viewOnly && !!user.email;
  const [home, trips, cities] = await Promise.all([
    !allCities || canReturn ? imCity(user.personId ?? "") : "", listTrips(), hubCities(),
  ]);
  const city = allCities ? "" : home;
  const options = canReturn ? returnOptions(trips, home) : [];
  const ownReturns = canReturn && !allCities ? trips.filter(tr => tr.return_of && !tr.cancel_at &&
    tr.owner_email?.trim().toLowerCase() === user.email?.trim().toLowerCase()) : [];
  const mine = trips.flatMap(deliveries).filter((tr) => !tr.cancel_at && (allCities || (!!city && destinationMatches(city, tr.to_city))));
  // Filters (user 2026-12-21): IFO, city (either end of the trip) and travel date, kept in the address.
  const fIfo = one(sp.ifo) ?? "";
  const fCity = one(sp.city) ?? "";
  const fDate = one(sp.date) ?? "";
  const showPhotos = one(sp.photos) === "1";
  const ifoOptions = [...new Map(mine.map((tr) => [tr.ifo_id, tr.ifo_name])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const cityOptions = [...new Set([...cities, ...mine.flatMap((tr) => [tr.from_city, tr.to_city])])].sort();
  const all = mine.filter(
    (tr) => (!fIfo || tr.ifo_id === fIfo) && (!fCity || includesHub(tr.from_city, fCity) || includesHub(tr.to_city, fCity)) && (!fDate || tr.travel_date === fDate),
  );
  const link = (q: Record<string, string>) => `/ifo-trips/arrivals?${new URLSearchParams(Object.entries({ city: fCity, ...q }).filter(([, v]) => v))}`;
  // Clicking an IFO's name shows every photo of their trips on that day.
  const gallery = showPhotos && fIfo && fDate ? all : [];
  const month = istTimestamp().slice(0, 7);
  const onWay = all.filter((tr) => !tr.checkins.arrived && !tr.result);
  const toCheck = all.filter((tr) => tr.checkins.arrived && !tr.result);
  const done = all.filter((tr) => tr.result);
  const history = historyPage(all, one(sp.page));
  const pager = <TripPages page={history.page} pages={history.pages}
    href={page => `${link({ifo: fIfo, date: fDate, page: String(page), photos: showPhotos ? "1" : ""})}#history`} />;
  const visible = new Map([...history.rows, ...gallery, ...ownReturns, ...toCheck].map(tr => [tr.trip_id, tr]));
  const roles = new Map(await Promise.all([...visible.values()].map(async tr => [tr.trip_id, await reviewRole(user, tr)] as const)));
  const ok = one(sp.ok);
  const error = one(sp.error);

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1 id="top">IFO arrivals{city ? `: ${city}` : ""}</h1>
        <p className={styles.muted}>
          {allCities ? "IFOs travelling to every city." : "IFOs coming to your hub city."}
          {!readOnly && " When one reaches the hub, count the items and confirm."}
        </p>
        {!allCities && !city && <p className={t.msgErr}>Your login isn&apos;t linked to an IM with a hub in Manage people, so no city is known.</p>}
        {ok && <p className={t.msgOk}>{ok}</p>}
        {error && <p className={t.msgErr}>{error}</p>}

        {canReturn && home && <section className={styles.card} style={{ marginTop: 12 }}>
          <h2>Create return trip</h2>
          {options.length ? <form action={createImReturn} className={t.quickReturn}>
            <label className={t.label}>IFO
              <select name="arrival" required className={t.input} defaultValue="">
                <option value="" disabled>Choose an IFO</option>
                {options.map(tr => <option key={`${tr.trip_id}:${tr.stop_key ?? ""}`} value={tr.trip_id}>{tr.ifo_name} · {tr.to_city} → {tr.from_city}</option>)}
              </select>
            </label>
            <div className={t.form}>
              {TRIP_ITEMS.map(([key, label]) => <label key={key} className={t.label}>{label}
                <input className={t.input} type="number" inputMode="numeric" min={0} max={999} step={1} placeholder="0" name={`n_${key}`} />
              </label>)}
            </div>
            <p className={styles.muted}>Departure is recorded when you submit (IST). The return uses the original travel mode.</p>
            <button type="submit" className={t.primary}>Create return trip</button>
          </form> : <p className={styles.muted}>No IFOs at {home} are waiting for a return trip.</p>}
          {ownReturns.length > 0 && <details>
            <summary className={t.reviewToggle}>Returns I created ({ownReturns.length})</summary>
            {ownReturns.map(tr => <div key={`${tr.trip_id}:${tr.stop_key ?? ""}`} style={{marginTop:12}}>
              <strong>{tr.ifo_name} · {tr.from_city} → {tr.to_city}</strong>
              <p className={styles.muted}>{tr.travel_date} · {tr.travel_time} IST · {totalOf(tr.items)} items</p>
              <TripFiles tr={tr} role={roles.get(tr.trip_id)} canReject={canReject} />
            </div>)}
          </details>}
        </section>}

        <FilterForm className={`${styles.card} ${t.filterBar}`} style={{ marginTop: 8 }}>
          <label className={t.label}>
            IFO
            <select className={t.input} name="ifo" defaultValue={fIfo}>
              <option value="">All IFOs</option>
              {ifoOptions.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className={t.label}>
            City
            <select className={t.input} name="city" defaultValue={fCity}>
              <option value="">All cities</option>
              {cityOptions.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className={t.label}>
            Date
            <input className={t.input} type="date" name="date" defaultValue={fDate} />
          </label>
          <div className={t.filterButtons}>
            <button className={t.primary} type="submit">
              Show
            </button>
            {!readOnly && canAccessIfoRecords(user) && <a className={t.light} href={`/api/ifo-trips?${new URLSearchParams({view:"arrivals",ifo:fIfo,city:fCity,date:fDate})}`} download>Download Excel</a>}
            {(fIfo || fCity || fDate) && (
              <Link className={t.light} href="/ifo-trips/arrivals">
                Clear
              </Link>
            )}
          </div>
        </FilterForm>

        {gallery.length > 0 && (
          <div className={styles.card} style={{ marginTop: 12 }}>
            <div className={t.galleryHead}>
              <h3 className={t.stepTitle}>
                Photos: {gallery[0].ifo_name} · {fDate}
              </h3>
              <Link className={t.light} href={link({ ifo: fIfo, date: fDate })}>
                Close
              </Link>
            </div>
            {gallery.map((tr) => {
              const shots: { photo: PhotoReviews; key: string; label: string; url: string; location?: PhotoLocation | null; at?: string }[] = [
                ...Object.entries(tr.photos ?? {}).map(([k, p]) => ({
                  key: k, photo: p,
                  label: isOtherKey(k) ? "Other items" : `${labelOf(k as TripItem)} (${tr.items[k as TripItem] ?? 0})`,
                  url: p.url,
                  at: p.at,
                  location: p.location,
                })),
                ...PHOTO_STEPS.filter((s) => s !== "arrived" && tr.checkins[s]?.photo).map((s) => ({
                  key: s, photo: tr.checkins[s]!,
                  label: STEP_LABEL[s],
                  url: tr.checkins[s]!.photo,
                  at: tr.checkins[s]!.at,
                  location: tr.checkins[s]!,
                })),
                ...hubPhotos(tr).map(({slot, photo, label, url}) => ({
                  key:slot, photo, label, url, at:photo.at, location:photo,
                })),
              ];
              return (
                <div key={`${tr.trip_id}:${tr.stop_key ?? ""}`} style={{ marginTop: 10 }}>
                  <b>
                    {tr.from_city} → {tr.to_city}
                  </b>
                  <span className={styles.muted}>
                    {" "}
                    · {MODE_LABEL[modeOf(tr)]}
                    {tr.return_of ? " · return" : ""}
                    {receiptsOf(tr).map((r, i, all) => (
                      <span key={r.url}>
                        {" · "}
                        <a href={r.url} target="_blank" rel="noreferrer">
                          Items receipt PDF{all.length > 1 ? ` ${i + 1}` : ""}
                        </a>
                        {" · "}<a href={r.url} download>Download PDF</a>
                      </span>
                    ))}
                  </span>
                  {shots.length === 0 ? (
                    <p className={styles.muted}>No photos uploaded yet.</p>
                  ) : (
                    <div className={t.photoGrid}>
                      {shots.map((x) => (
                        <div key={x.key} className={t.photoBoxOk}>
                          <a href={x.url} target="_blank" rel="noreferrer">
                          <b>
                            {x.label}
                            {x.at ? ` · ${clock(x.at)}` : ""}
                          </b>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img className={t.bigPhoto} src={x.url} alt={x.label} loading="lazy" />
                          </a>
                          <PhotoLocationLink location={x.location} />
                          <PhotoReview id={tr.trip_id} slot={x.key} photo={x.photo} url={x.url} role={roles.get(tr.trip_id)} canReject={canReject} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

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

        {!readOnly && toCheck.map((tr) => (
          <form key={`${tr.trip_id}:${tr.stop_key ?? ""}`} action={confirmArrival} className={styles.card} style={{ marginTop: 12 }}>
            <input type="hidden" name="id" value={tr.trip_id} />
            {tr.stop_key && <input type="hidden" name="stop_key" value={tr.stop_key} />}
            <h3 className={t.stepTitle}>
              Check items: {tr.stop_number && `Stop ${tr.stop_number} · `}{tr.ifo_name} ({tr.from_city} → {tr.to_city})
            </h3>
            <TripNote note={tr.trip_note} />
            <div className={t.shot}>
              {tr.checkins.arrived && (
                <a href={tr.checkins.arrived.photo} target="_blank" rel="noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img className={t.photo} loading="lazy" decoding="async" src={tr.checkins.arrived.photo} alt="Photo at the hub" />
                </a>
              )}
              <span className={styles.muted}>
                Reached {formatIst(tr.checkins.arrived!.at)}
                {receiptsOf(tr).map((r, i, all) => (
                  <span key={r.url}>
                    {" · "}
                    <a href={r.url} target="_blank" rel="noreferrer">
                      items receipt PDF{all.length > 1 ? ` ${i + 1}` : ""}
                    </a>
                  </span>
                ))}
              </span>
            </div>
            {tr.checkins.arrived && <PhotoReview id={tr.trip_id} slot={tr.stop_key ?? "arrived"} photo={tr.checkins.arrived} url={tr.checkins.arrived.photo} role={roles.get(tr.trip_id)} canReject={canReject} />}
            {tr.checkins.arrived?.note && <p className={t.warnNote}>{tr.checkins.arrived.note}</p>}
            {Object.keys(tr.photos ?? {}).length > 0 && (
              <div className={t.photoGrid}>
                {Object.entries(tr.photos).map(([k, p]) => (
                  <div key={k} className={t.photoBoxOk}>
                    <a href={p.url} target="_blank" rel="noreferrer">
                    <b>{isOtherKey(k) ? "Other items" : `${labelOf(k as TripItem)} (${tr.items[k as TripItem] ?? 0})`}</b>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img className={t.photo} loading="lazy" decoding="async" src={p.url} alt="Item photo from the IFO" />
                    </a>
                    <PhotoLocationLink location={p.location} />
                    <PhotoReview id={tr.trip_id} slot={k} photo={p} url={p.url} role={roles.get(tr.trip_id)} canReject={canReject} />
                  </div>
                ))}
              </div>
            )}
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

        <div id="history" className={styles.card} style={{ marginTop: 12 }}>
          {pager}
          {all.length === 0 ? (
            <p className={styles.muted}>{mine.length ? "No trips match these filters." : "No IFO trips to this city yet."}</p>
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
                  {history.rows.map((tr) => {
                    const w = whereNow(tr);
                    const off = tr.result ? mismatches(tr.items, tr.received) : [];
                    return (
                      <tr key={`${tr.trip_id}:${tr.stop_key ?? ""}`}>
                        <td>
                          <Link prefetch={false} className={t.nameLink} href={`${link({ ifo: tr.ifo_id, date: tr.travel_date, photos: "1" })}#top`} title="See all photos of this IFO on this day">
                            {tr.ifo_name}
                          </Link>
                        </td>
                        <td>
                          {tr.from_city} → {tr.to_city}
                          <span className={styles.muted}>
                            {" "}
                            · {MODE_LABEL[modeOf(tr)]}
                            {tr.return_of ? " · return" : ""}
                          </span>
                          <TripNote note={tr.trip_note} />
                        </td>
                        <td>{tr.travel_date}</td>
                        <td>
                          <Chip tone={w.tone}>{w.text}</Chip>
                          <TripFiles tr={tr} role={roles.get(tr.trip_id)} canReject={canReject} />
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
          {pager}
        </div>
      </main>
    </div>
  );
}
