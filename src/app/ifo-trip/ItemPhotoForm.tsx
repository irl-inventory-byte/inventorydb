import { uploadItemPhoto } from '../ifo-trips/actions';
import StampedPhotoField from './StampedPhotoField';
import t from '../ifo-trips/trip.module.css';

export default function ItemPhotoForm({ tripId, k, replace }: { tripId: string; k: string; replace: boolean }) {
  return <form action={uploadItemPhoto} className={t.photoForm}>
    <input type="hidden" name="id" value={tripId} />
    <input type="hidden" name="key" value={k} />
    <StampedPhotoField button={replace ? 'Replace photo' : 'Upload photo'} secondary={replace} />
  </form>;
}
