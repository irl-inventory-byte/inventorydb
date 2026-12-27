import { photoVerified, type PhotoReviews, type PhotoRole } from '@/lib/ifo-trip';
import { formatIst } from '@/lib/time';
import { Chip } from '../demo-rigs/chips';
import ApprovePhoto from './ApprovePhoto';
import t from './trip.module.css';

export function PhotoStatus({photo}: {photo: PhotoReviews}) {
  return photoVerified(photo) ? <Chip tone="green">Photo verified</Chip> :
    <Chip tone="grey">{photo.owner ? 'Pending reviewer approval' : photo.admin ? 'Pending owner approval' : 'Pending verification'}</Chip>;
}

export default function PhotoReview({id, slot, url, photo, role}: {
  id: string; slot: string; url: string; photo: PhotoReviews; role?: PhotoRole;
}) {
  return <span className={t.review}>
    <a href={url} download>Download photo</a>
    <PhotoStatus photo={photo} />
    {(['owner','admin'] as const).map(r => {
      const approval = photo[r];
      return approval && <small key={r}>{r === 'owner' ? 'Event owner' : 'Reviewer'}: {approval.name} · {formatIst(approval.at)}</small>;
    })}
    {role && !photo[role] && <ApprovePhoto key={url} id={id} slot={slot} url={url} role={role} />}
  </span>;
}
