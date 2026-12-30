import { photoVerified, type PhotoReviews, type PhotoRole } from '@/lib/ifo-trip';
import { formatIst } from '@/lib/time';
import { Chip } from '../demo-rigs/chips';
import ApprovePhoto from './ApprovePhoto';
import t from './trip.module.css';

export function PhotoStatus({photo, desk = false}: {photo: PhotoReviews; desk?: boolean}) {
  if (photo.rejected) return <span className={t.rejected}>
    <Chip tone="red">Photo rejected</Chip>
    <span>Reason: {photo.rejected.reason}</span>
  </span>;
  return photoVerified(photo) ? <Chip tone="green">Photo verified</Chip> :
    <Chip tone="grey">{desk ? 'Pending owner approval' : photo.owner ? 'Pending reviewer approval' : photo.admin ? 'Pending owner approval' : 'Pending verification'}</Chip>;
}

export default function PhotoReview({id, slot, url, photo, role, canReject}: {
  id: string; slot: string; url: string; photo: PhotoReviews; role?: PhotoRole; canReject?: boolean;
}) {
  const approvalRole = role && !photo[role] ? role : undefined;
  return <span className={t.review}>
    <a href={url} download>Download photo</a>
    <PhotoStatus photo={photo} desk={role === 'finalOwner'} />
    {photo.finalOwner && <small>Owner: {photo.finalOwner.name} · {formatIst(photo.finalOwner.at)}</small>}
    {(['owner','admin'] as const).map(r => {
      const approval = photo[r];
      return approval && <small key={r}>{r === 'owner' ? 'Event owner' : 'Reviewer'}: {approval.name} · {formatIst(approval.at)}</small>;
    })}
    {photo.rejected && <small>Rejected by {photo.rejected.name} · {formatIst(photo.rejected.at)}</small>}
    {!photo.rejected && !photoVerified(photo) && (approvalRole || canReject) &&
      <ApprovePhoto key={url} id={id} slot={slot} url={url} role={approvalRole} canReject={canReject} />}
  </span>;
}
