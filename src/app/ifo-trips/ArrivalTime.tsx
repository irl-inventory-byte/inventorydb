import { arrivals } from "@/lib/ifo-stops";
import { timeText, type IfoTrip } from "@/lib/ifo-trip";
import { istTimestamp } from "@/lib/time";
import styles from "../dashboard/dashboard.module.css";

export default function ArrivalTime({ trip }: { trip: IfoTrip }) {
  const stops = arrivals(trip);
  return stops.map(({ key, city, photo, hubEta }) => {
    const actual = photo?.at;
    const estimate = !trip.cancel_at && !trip.result && !photo ? hubEta : undefined;
    const timestamp = actual || estimate;
    const ms = timestamp ? Date.parse(timestamp) : NaN;
    const local = Number.isFinite(ms) ? istTimestamp(new Date(ms)) : "";
    const day = local.slice(0, 10);
    return (
      <div key={key}>
        {stops.length > 1 && <span className={styles.muted}>{city}: </span>}
        {local ? (
          <time dateTime={local}>
            {!actual && <span className={styles.muted}>ETA </span>}
            {timeText(local.slice(11, 16))}
            {day !== trip.travel_date && <small className={styles.muted}> · {day}</small>}
          </time>
        ) : <span className={styles.muted} aria-label="No arrival time">—</span>}
      </div>
    );
  });
}
