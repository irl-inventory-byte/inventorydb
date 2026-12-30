import { arrivals, hubSteps, itemText, routeLabel } from '@/lib/ifo-stops';
import LiveTripLocation from "./LiveTripLocation";
import { durationMinutes } from "@/lib/duration";
import { TripNote } from "../ifo-trips/TripNote";
import { PhotoStatus } from "../ifo-trips/PhotoReview";
import { requireRole } from "@/lib/authz";
import {
  MODE_LABEL,
  OTHER_PHOTOS,
  STEP_LABEL,
  TRIP_ITEMS,
  isDone,
  labelOf,
  modeOf,
  nextStep,
  otherKey,
  photoKeys,
  photoStepsOf,
  receiptsOf,
  MAX_RECEIPTS,
  stepsOf,
  timeText,
  totalOf,
  whereNow,
  type CheckIn,
  type IfoTrip,
  type ItemPhoto,
  type PhotoStep,
  type Step,
} from "@/lib/ifo-trip";
import { listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { formatIst } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { Chip } from "../demo-rigs/chips";
import { addReceipts, uploadReceipt } from "../ifo-trips/actions";
import SubmitButton from "./SubmitButton";
import PhotoLocationLink from "../ifo-trips/PhotoLocationLink";
import ItemPhotoForm from "./ItemPhotoForm";
import t from "../ifo-trips/trip.module.css";
import ViewPhoto from "./ViewPhoto";
import PhotoCheckIn from "./PhotoCheckIn";

const mapLink = (p: [number, number]) => `https://www.google.com/maps/search/?api=1&query=${p[0]},${p[1]}`;
const routeLink = (from: [number, number], to: [number, number]) =>
  `https://www.google.com/maps/dir/?api=1&origin=${from[0]},${from[1]}&destination=${to[0]},${to[1]}`;

function Done({ c, target, label }: { c: CheckIn; target?: string; label: string }) {
  return (
    <>
      <div className={t.shot}>
        <ViewPhoto key={c.photo} url={c.photo} label={label} />
        <div>
          <b>{formatIst(c.at)}</b> ·{" "}
          <a href={mapLink([c.lat, c.lng])} target="_blank" rel="noreferrer">
            {c.area && `${c.area} · `}{c.lat.toFixed(4)}, {c.lng.toFixed(4)}
          </a>{" "}
          {c.away !== undefined && c.away <= 1500 && <Chip tone="green">At the right place ✓</Chip>}
        </div>
      </div>
      <PhotoStatus photo={c} />
      {c.note && <p className={t.warnNote}>{c.note}</p>}
      {c.eta_label && <span className={t.eta}>{c.eta_label.replace(
        /: about (?:(\d+) h ?)?(?:(\d+) min)?(?= →)/,
        (_, h, m) => `: about ${durationMinutes(Number(h || 0) * 60 + Number(m || 0))}`,
      )}</span>}
      {c.target && (
        <p style={{ marginTop: 6 }}>
          <a href={routeLink([c.lat, c.lng], c.target)} target="_blank" rel="noreferrer">
            Open the way to {target} in Maps
          </a>
        </p>
      )}
    </>
  );
}

const PHOTO: Record<PhotoStep, { title: (tr: IfoTrip) => string; help: (tr: IfoTrip) => string; button: string; target: (tr: IfoTrip) => string }> = {
  left_hub: {
    title: () => "Leaving the hub",
    help: (tr) =>
      modeOf(tr) === "cab"
        ? `Take a photo at the ${tr.from_city} hub. You'll see the road time to the ${tr.to_city} hub.`
        : `Take a photo at the ${tr.from_city} hub. You'll see the road time to the airport.`,
    button: "Save: leaving the hub",
    target: (tr) => (modeOf(tr) === "cab" ? `the ${tr.to_city} hub` : `${tr.from_city} airport`),
  },
  airport: {
    title: () => "At the airport",
    help: (tr) => `Take a photo at the airport. You'll see roughly when you land in ${tr.to_city}.`,
    button: "Save: at the airport",
    target: () => "",
  },
  landed: {
    title: (tr) => `Landed in ${tr.to_city}`,
    help: (tr) => `Take a photo at the ${tr.to_city} airport. You'll see the ${tr.to_city} hub and the time to get there.`,
    button: "Save: landed",
    target: (tr) => `the ${tr.to_city} hub`,
  },
  arrived: {
    title: (tr) => `Reached the ${tr.to_city} hub`,
    help: (tr) => `Take a photo at the ${tr.to_city} hub. The IM there then checks your items.`,
    button: "Save: reached the hub",
    target: () => "",
  },
};

/**
 * MY TRIP (IFO): the only tile an IFO sees. Items set by Admin (view only), then the steps in order:
 * receipt PDF → photo + location at the hub, airport, landing and the other hub. Rules in lib/ifo-trip.ts.
 */
export default async function MyTripPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole("ifo");
  const sp = await searchParams;
  const trips = user.personId ? await listTrips({ ifoId: user.personId }) : [];
  // Open = the IFO still has steps to do. A return trip opens once its going trip reached the hub.
  const byId = new Map(trips.map((x) => [x.trip_id, x]));
  const goingDone = (x: IfoTrip) => {
    const g = x.return_of ? byId.get(x.return_of) : undefined;
    return !g || !!g.checkins.arrived || !!g.result || !!g.cancel_at;
  };
  const open = trips.filter((x) => !x.cancel_at && !x.result && !x.checkins.arrived && goingDone(x));
  // The oldest open trip first (do one trip at a time); else the latest one.
  const sorted = open.sort(
    (a, b) => a.travel_date.localeCompare(b.travel_date) || a.travel_time.localeCompare(b.travel_time) || a.created_at.localeCompare(b.created_at),
  );
  const trip = sorted[0] ?? trips.find((x) => !x.cancel_at);
  const going = trip?.return_of ? byId.get(trip.return_of) : undefined;
  const ok = one(sp.ok);
  const error = one(sp.error);

  return (
    <div className={styles.root}>
      <main className={styles.wrap} style={{ maxWidth: 760 }}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <LiveTripLocation />
        {ok && <p className={t.msgOk}>{ok}</p>}
        {error && <p className={t.msgErr}>{error}</p>}
        {!user.personId ? (
          <div className={styles.card}>
            <h1>My trip</h1>
            <p>Your login isn&apos;t linked to an IFO in Manage people yet. Ask an Admin to link it.</p>
          </div>
        ) : !trip ? (
          <div className={styles.card}>
            <h1>My trip</h1>
            <p>No trip for you yet. Admin creates your trip with the items you carry.</p>
          </div>
        ) : (
          <TripView trip={trip} more={open.length - 1} going={going} />
        )}
      </main>
    </div>
  );
}

function PhotoBox({ trip, k, label, photo, now }: { trip: IfoTrip; k: string; label: string; photo?: ItemPhoto; now: boolean }) {
  const locked = !!trip.receipt;
  return (
    <div className={photo ? t.photoBoxOk : t.photoBox}>
      <b>{label}</b>
      {photo && (
        <div className={t.shot}>
          <ViewPhoto key={photo.url} url={photo.url} label={label} />
          <span className={styles.muted}>{formatIst(photo.at)}</span>
        </div>
      )}
      {photo && <PhotoStatus photo={photo} />}
      <PhotoLocationLink location={photo?.location} />
      {!locked && now && (
        <ItemPhotoForm tripId={trip.trip_id} k={k} replace={!!photo} />
      )}
    </div>
  );
}

function TripView({ trip, more, going }: { trip: IfoTrip; more: number; going?: IfoTrip }) {
  const now = nextStep(trip);
  const stops = arrivals(trip);
  const firstLeg = {...trip, to_city: stops[0].city};
  const visits = hubSteps(trip);
  const upcoming = now === "arrived" ? visits.find(stop=>!stop.photo) : undefined;
  const w = whereNow(trip);
  const steps = stepsOf(trip);
  const cls = (s: Step) => (isDone(trip, s) ? t.stepDone : s === now ? t.stepNow : t.stepLater);
  const need = photoKeys(trip);
  const photos = trip.photos ?? {};
  // Photos can be added or replaced from the start until the receipt is uploaded.
  const photoOpen = !trip.receipt && !trip.cancel_at;
  const others = Array.from({ length: OTHER_PHOTOS }, (_, i) => otherKey(i + 1));
  const shownOthers = others.filter((k, i) => photos[k] || i === others.findIndex((x) => !photos[x]));
  return (
    <>
      <h1>
        {trip.return_of ? "Return trip" : "My trip"}: {trip.from_city} → {routeLabel(trip)}
      </h1>
      <p className={styles.muted}>
        {MODE_LABEL[modeOf(trip)]} · {totalOf(trip.items)} items · {trip.travel_date}
        {trip.travel_time ? ` at ${timeText(trip.travel_time)}` : ""} · <Chip tone={w.tone}>{w.text}</Chip>
        {more > 0 && <> · {more} more trip{more === 1 ? "" : "s"} after this one</>}
      </p>
      <TripNote note={trip.trip_note} />
      {stops.length > 1 && <section className={styles.card}>
        <h2 className={t.stepTitle}>Deliveries by hub</h2>
        {stops.map(stop => <p key={stop.key}><b>{stop.number}. {stop.city}</b> · {itemText(stop.items)}<br />
          {trip.stop_results?.[stop.key]?.result === 'short' ? 'Items short' : trip.stop_results?.[stop.key] ? 'Checked' : stop.photo ? 'Reached' : 'Pending'}
        </p>)}
      </section>}
      {going && (
        <p className={t.rule}>
          Going trip {going.from_city} → {going.to_city} ({going.travel_date}):{" "}
          {going.result ? (going.result === "ok" ? "checked, all items correct" : "checked, items short") : going.checkins.arrived ? "reached, IM to check" : "cancelled"}.
        </p>
      )}
      <div className={t.steps}>
        <span className={t.pillDone}>Items</span>
        {steps.map((s, i) => s === "arrived" && stops.length > 1 ? visits.map((visit, j) => (
          <span key={visit.key} className={visit.photo ? t.pillDone : visit === upcoming ? t.pillNow : t.pill}>
            {i + j + 1} {visit.departure ? "Left" : "Reach"} {visit.city}
          </span>
        )) : (
          <span key={s} className={isDone(trip, s) ? t.pillDone : s === now ? t.pillNow : t.pill}>
            {i + 1} {STEP_LABEL[s]}
          </span>
        ))}
      </div>

      <div className={`${styles.card} ${t.stepDone}`}>
        <h3 className={t.stepTitle}>Items I&apos;m carrying</h3>
        <table className={styles.table} style={{ maxWidth: 380 }}>
          <tbody>
            {TRIP_ITEMS.filter(([k]) => trip.items[k]).map(([k, l]) => (
              <tr key={k}>
                <td>{l}</td>
                <td className={styles.num}>{trip.items[k]}</td>
              </tr>
            ))}
            <tr>
              <td>
                <b>Total</b>
              </td>
              <td className={styles.num}>
                <b>{totalOf(trip.items)}</b>
              </td>
            </tr>
          </tbody>
        </table>
        <p className={t.rule}>Something wrong in this list? Tell Admin. Only Admin can change it.</p>
      </div>

      <div className={`${styles.card} ${cls("photos")}`}>
        <h3 className={t.stepTitle}>
          1. Photo of each item {isDone(trip, "photos") && <Chip tone="green">Done</Chip>}
        </h3>
        <p className={styles.muted}>Upload one photo per item. GPS coordinates are required for every photo. Allow location when taking or selecting a photo. The date, IST time, nearby area and current GPS coordinates will appear on the photo and all downloads. Other items are optional.</p>
        <div className={t.photoGrid}>
          {need.map((k) => (
            <PhotoBox key={k} trip={trip} k={k} label={`${labelOf(k)} (${trip.items[k]})`} photo={photos[k]} now={photoOpen} />
          ))}
          {(photoOpen ? shownOthers : others.filter((k) => photos[k])).map((k) => (
            <PhotoBox key={k} trip={trip} k={k} label="Other items (optional)" photo={photos[k]} now={photoOpen} />
          ))}
        </div>
      </div>

      <div className={`${styles.card} ${cls("receipt")}`}>
        <h3 className={t.stepTitle}>2. Upload items receipt {trip.receipt && <Chip tone="green">Done</Chip>}</h3>
        <p className={styles.muted}>PDF only. More than one? Pick them all at once, or add more until you leave the hub. Opens after every item photo is in; the photos are locked after this.</p>
        {trip.receipt ? (
          <>
            {receiptsOf(trip).map((r, i) => (
              <p key={r.url} style={{ margin: "4px 0" }}>
                <a href={r.url} target="_blank" rel="noreferrer">
                  📄 {r.name || `Receipt ${i + 1}`}
                </a>{" "}
                <span className={styles.muted}>uploaded {formatIst(r.at)}</span>
              </p>
            ))}
            {!trip.checkins.left_hub && !trip.cancel_at && receiptsOf(trip).length < MAX_RECEIPTS && (
              <form action={addReceipts} style={{ marginTop: 8 }}>
                <input type="hidden" name="id" value={trip.trip_id} />
                <input className={t.input} type="file" name="file" accept="application/pdf,.pdf" multiple required />
                <div style={{ marginTop: 10 }}>
                  <SubmitButton className={t.light} label="Add more receipts" />
                </div>
              </form>
            )}
          </>
        ) : now === "receipt" ? (
          <form action={uploadReceipt}>
            <input type="hidden" name="id" value={trip.trip_id} />
            <input className={t.input} type="file" name="file" accept="application/pdf,.pdf" multiple required />
            <div style={{ marginTop: 10 }}>
              <SubmitButton className={t.primary} label="Upload items receipt" />
            </div>
          </form>
        ) : null}
      </div>

      {photoStepsOf(trip).map((s, i) => {
        if (s === 'arrived' && stops.length > 1) return visits.map((stop, j) => {
          const current = upcoming === stop;
          const label = `${stop.departure ? "Left" : "Reached"} ${stop.city} hub`;
          return <div key={stop.key} className={`${styles.card} ${stop.photo ? t.stepDone : current ? t.stepNow : t.stepLater}`}>
            <h3 className={t.stepTitle}>{i + 3 + j}. {stop.departure ? "Left" : "Reach"} {stop.city} hub {stop.photo && <Chip tone="green">Done</Chip>}</h3>
            {stop.departure
              ? !stop.photo && <p>Take a photo as you leave {stop.city} for {stops[stop.number].city}.</p>
              : <p>Deliver here: {itemText(stop.items)}</p>}
            {stop.photo ? <Done c={stop.photo} label={label} /> : current ?
              <PhotoCheckIn tripId={trip.trip_id} step={stop.key} button={label} /> : <p>Complete the previous steps first.</p>}
          </div>;
        });
        const c = trip.checkins[s];
        const info = PHOTO[s];
        return (
          <div key={s} className={`${styles.card} ${cls(s)}`}>
            <h3 className={t.stepTitle}>
              {i + 3}. {info.title(firstLeg)} {c && <Chip tone="green">Done</Chip>}
            </h3>
            <p className={styles.muted}>{info.help(firstLeg)}</p>
            {c ? <Done c={c} label={info.title(firstLeg)} target={info.target(firstLeg)} /> : now === s ? <PhotoCheckIn tripId={trip.trip_id} step={s} button={info.button} /> : null}
          </div>
        );
      })}

      {trip.result && (
        <div className={styles.card}>
          <h3 className={t.stepTitle}>Checked by the IM</h3>
          <p>
            <Chip tone={trip.result === "ok" ? "green" : "red"}>{trip.result === "ok" ? "All items correct" : "Items short"}</Chip>{" "}
            <span className={styles.muted}>
              {trip.received_by} · {formatIst(trip.received_at)}
            </span>
          </p>
          {trip.received_note && <p>{trip.received_note}</p>}
        </div>
      )}
    </>
  );
}
