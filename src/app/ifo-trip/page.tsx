import { requireRole } from "@/lib/authz";
import { STEPS, STEP_LABEL, TRIP_ITEMS, isDone, nextStep, timeText, totalOf, whereNow, type CheckIn, type IfoTrip, type PhotoStep } from "@/lib/ifo-trip";
import { listTrips } from "@/lib/ifo-trip-store";
import { one } from "@/lib/labels";
import { formatIst } from "@/lib/time";
import BackLink from "../BackLink";
import styles from "../dashboard/dashboard.module.css";
import { Chip } from "../demo-rigs/chips";
import { uploadReceipt } from "../ifo-trips/actions";
import t from "../ifo-trips/trip.module.css";
import PhotoCheckIn from "./PhotoCheckIn";

const mapLink = (p: [number, number]) => `https://www.google.com/maps/search/?api=1&query=${p[0]},${p[1]}`;
const routeLink = (from: [number, number], to: [number, number]) =>
  `https://www.google.com/maps/dir/?api=1&origin=${from[0]},${from[1]}&destination=${to[0]},${to[1]}`;

function Done({ c, target }: { c: CheckIn; target?: string }) {
  return (
    <>
      <div className={t.shot}>
        <a href={c.photo} target="_blank" rel="noreferrer">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className={t.photo} src={c.photo} alt="Check-in photo" />
        </a>
        <div>
          <b>{formatIst(c.at)}</b> ·{" "}
          <a href={mapLink([c.lat, c.lng])} target="_blank" rel="noreferrer">
            {c.lat.toFixed(4)}, {c.lng.toFixed(4)}
          </a>{" "}
          {c.away !== undefined && c.away <= 1500 && <Chip tone="green">At the right place ✓</Chip>}
        </div>
      </div>
      {c.note && <p className={t.warnNote}>{c.note}</p>}
      {c.eta_label && <span className={t.eta}>{c.eta_label}</span>}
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
    help: (tr) => `Take a photo at the ${tr.from_city} hub. You'll see the road time to the airport.`,
    button: "Save: leaving the hub",
    target: (tr) => `${tr.from_city} airport`,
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
  const open = trips.filter((x) => !x.cancel_at && !x.result);
  // The oldest open trip first (do one trip at a time); else the latest finished one.
  const trip = open.sort((a, b) => a.travel_date.localeCompare(b.travel_date) || a.created_at.localeCompare(b.created_at))[0] ?? trips.find((x) => !x.cancel_at);
  const ok = one(sp.ok);
  const error = one(sp.error);

  return (
    <div className={styles.root}>
      <main className={styles.wrap} style={{ maxWidth: 760 }}>
        <p className={styles.back}>
          <BackLink />
        </p>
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
          <TripView trip={trip} more={open.length - 1} />
        )}
      </main>
    </div>
  );
}

function TripView({ trip, more }: { trip: IfoTrip; more: number }) {
  const now = nextStep(trip);
  const w = whereNow(trip);
  const cls = (s: (typeof STEPS)[number]) => (isDone(trip, s) ? t.stepDone : s === now ? t.stepNow : t.stepLater);
  return (
    <>
      <h1>
        My trip: {trip.from_city} → {trip.to_city}
      </h1>
      <p className={styles.muted}>
        {totalOf(trip.items)} items · {trip.travel_date}
        {trip.travel_time ? ` at ${timeText(trip.travel_time)}` : ""} · <Chip tone={w.tone}>{w.text}</Chip>
        {more > 0 && <> · {more} more trip{more === 1 ? "" : "s"} after this one</>}
      </p>
      <div className={t.steps}>
        <span className={t.pillDone}>1 Items</span>
        {STEPS.map((s, i) => (
          <span key={s} className={isDone(trip, s) ? t.pillDone : s === now ? t.pillNow : t.pill}>
            {i + 2} {STEP_LABEL[s]}
          </span>
        ))}
      </div>

      <div className={`${styles.card} ${t.stepDone}`}>
        <h3 className={t.stepTitle}>1. Items I&apos;m carrying</h3>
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

      <div className={`${styles.card} ${cls("receipt")}`}>
        <h3 className={t.stepTitle}>2. Upload flight receipt {trip.receipt && <Chip tone="green">Done</Chip>}</h3>
        <p className={styles.muted}>PDF only.</p>
        {trip.receipt ? (
          <p>
            <a href={trip.receipt} target="_blank" rel="noreferrer">
              📄 {trip.receipt_name}
            </a>{" "}
            <span className={styles.muted}>uploaded {formatIst(trip.receipt_at)}</span>
          </p>
        ) : now === "receipt" ? (
          <form action={uploadReceipt}>
            <input type="hidden" name="id" value={trip.trip_id} />
            <input className={t.input} type="file" name="file" accept="application/pdf,.pdf" required />
            <div style={{ marginTop: 10 }}>
              <button className={t.primary} type="submit">
                Upload receipt
              </button>
            </div>
          </form>
        ) : null}
      </div>

      {(["left_hub", "airport", "landed", "arrived"] as const).map((s, i) => {
        const c = trip.checkins[s];
        const info = PHOTO[s];
        return (
          <div key={s} className={`${styles.card} ${cls(s)}`}>
            <h3 className={t.stepTitle}>
              {i + 3}. {info.title(trip)} {c && <Chip tone="green">Done</Chip>}
            </h3>
            <p className={styles.muted}>{info.help(trip)}</p>
            {c ? <Done c={c} target={info.target(trip)} /> : now === s ? <PhotoCheckIn tripId={trip.trip_id} step={s} button={info.button} /> : null}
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
