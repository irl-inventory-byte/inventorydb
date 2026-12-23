"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { uploadItemPhoto } from "../ifo-trips/actions";
import t from "../ifo-trips/trip.module.css";
import { shrinkInputPhoto } from "../shrink-photo";

/** One item photo upload. The photo is made smaller on the phone first, so it uploads on weak mobile data. */
export default function ItemPhotoForm({ tripId, k, replace }: { tripId: string; k: string; replace: boolean }) {
  const [preparing, setPreparing] = useState(false);
  const [ready, setReady] = useState(false);
  return (
    <form action={uploadItemPhoto} className={t.photoForm}>
      <input type="hidden" name="id" value={tripId} />
      <input type="hidden" name="key" value={k} />
      <input
        className={t.input}
        type="file"
        name="photo"
        accept="image/*"
        capture="environment"
        required
        onChange={async (e) => {
          const input = e.currentTarget;
          setPreparing(true);
          await shrinkInputPhoto(input);
          setPreparing(false);
          setReady(!!input.files?.length);
        }}
      />
      <Submit disabled={preparing || !ready} label={preparing ? "Preparing photo…" : replace ? "Replace photo" : "Upload photo"} primary={!replace} />
    </form>
  );
}

function Submit({ disabled, label, primary }: { disabled: boolean; label: string; primary: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button className={primary ? t.primary : t.light} type="submit" disabled={disabled || pending}>
      {pending ? "Uploading…" : label}
    </button>
  );
}
