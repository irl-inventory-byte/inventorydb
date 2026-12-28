import { arrivals } from '@/lib/ifo-stops';
import { PHOTO_STEPS, STEP_LABEL, photoVerified, type PhotoRole } from "@/lib/ifo-trip";
import PhotoReview from "./PhotoReview";
import t from "./trip.module.css";
import PhotoLocationLink from "./PhotoLocationLink";
import { isOtherKey, labelOf, receiptsOf, type IfoTrip, type TripItem } from "@/lib/ifo-trip";
import styles from "../dashboard/dashboard.module.css";

/** Links to the trip's item photos and receipt (for the desk and the IM). */
export default function TripFiles({ tr, role, canReject }: { tr: IfoTrip; role?: PhotoRole; canReject?: boolean }) {
  const photos = Object.entries(tr.photos ?? {});
  const shots = [
    ...photos.map(([slot, photo]) => ({slot, photo, url: photo.url, label: isOtherKey(slot) ? `Other items ${slot.slice(-1)}` : labelOf(slot as TripItem)})),
    ...PHOTO_STEPS.filter(slot => slot !== 'arrived' && tr.checkins[slot]?.photo).map(slot => ({slot, photo: tr.checkins[slot]!, url: tr.checkins[slot]!.photo, label: STEP_LABEL[slot]})),
    ...arrivals(tr).flatMap(({photo,city,key})=>photo?.photo ? [{slot:tr.stop_key ?? key,photo,url:photo.photo,label:`Reached ${city} hub`}] : []),
  ];
  const rejected = shots.filter(x => x.photo.rejected).length;
  if (!shots.length && !tr.receipt) return null;
  return (<>
    <span className={styles.muted} style={{ display: "block", marginTop: 4 }}>
      {photos.map(([k, p], i) => (
        <span key={k}>
          {i > 0 && " · "}
          <a href={p.url} target="_blank" rel="noreferrer">
            {isOtherKey(k) ? "Other" : labelOf(k as TripItem)}
          </a>
          {p.location !== undefined && <> · <PhotoLocationLink location={p.location} /></>}
        </span>
      ))}
      {receiptsOf(tr).map((r, i, all) => (
        <span key={r.url}>
          {(photos.length > 0 || i > 0) && " · "}
          <a href={r.url} target="_blank" rel="noreferrer">
            {all.length > 1 ? `Receipt ${i + 1}` : "Receipt"}
          </a>
          {" · "}<a href={r.url} download>Download PDF</a>
        </span>
      ))}
    </span>
    {!!shots.length && !tr.cancel_at && <details>
      <summary className={t.reviewToggle}>Photos · {shots.filter(x => photoVerified(x.photo)).length}/{shots.length} verified{rejected > 0 && ` · ${rejected} rejected`}</summary>
      <div className={t.reviewList}>
        <small>An IFO desk owner can verify a photo directly. Otherwise, the trip creator and a separate reviewer must approve it.</small>
        {shots.map(({slot, photo, url, label}) => <div key={slot}>
          <a href={url} target="_blank" rel="noreferrer">
            <b>{label}</b>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className={t.bigPhoto} src={url} alt={label} loading="lazy" />
          </a>
          <PhotoReview id={tr.trip_id} slot={slot} url={url} photo={photo} role={role} canReject={canReject} />
        </div>)}
      </div>
    </details>}
  </>);
}

