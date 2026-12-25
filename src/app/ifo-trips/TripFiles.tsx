import PhotoLocationLink from "./PhotoLocationLink";
import { isOtherKey, labelOf, receiptsOf, type IfoTrip, type TripItem } from "@/lib/ifo-trip";
import styles from "../dashboard/dashboard.module.css";

/** Links to the trip's item photos and receipt (for the desk and the IM). */
export default function TripFiles({ tr }: { tr: IfoTrip }) {
  const photos = Object.entries(tr.photos ?? {});
  if (!photos.length && !tr.receipt) return null;
  return (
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
        </span>
      ))}
    </span>
  );
}

