"use client";

import { useRef, useState } from "react";
import t from "../ifo-trips/trip.module.css";

export default function ViewPhoto({ url, label }: { url: string; label: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button type="button" className={t.viewPhoto} aria-haspopup="dialog" aria-label={`View photo: ${label}`}
        onClick={() => dialog.current?.showModal()}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img loading="lazy" decoding="async" className={t.photo} src={url} alt="" />
        <span>View photo</span>
      </button>
      <dialog ref={dialog} className={t.photoViewer} aria-label={label}>
        <div className={t.viewerBar}>
          <strong>{label}</strong>
          <button className={t.light} type="button" onClick={() => dialog.current?.close()}>Close</button>
        </div>
        {failed ? <p>Preview unavailable. Open the original photo to view or download it.</p> : (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img loading="lazy" decoding="async" className={t.fullPhoto} src={url} alt={label} onError={() => setFailed(true)} />
        )}
        <a href={url} target="_blank" rel="noreferrer">Open original photo ↗</a>
      </dialog>
    </>
  );
}
