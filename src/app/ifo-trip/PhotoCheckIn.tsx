import { checkIn } from '../ifo-trips/actions';
import StampedPhotoField from './StampedPhotoField';
import t from '../ifo-trips/trip.module.css';

export default function PhotoCheckIn({ tripId, step, button }: { tripId: string; step: string; button: string }) {
  return <form action={checkIn} className={t.photoForm} style={{marginTop:8}}>
    <input type="hidden" name="id" value={tripId} />
    <input type="hidden" name="step" value={step} />
    <small>GPS coordinates are required to check in. Your photo will include the date, IST time, nearby area and current GPS coordinates, including on downloads.</small>
    <StampedPhotoField button={button} />
  </form>;
}
