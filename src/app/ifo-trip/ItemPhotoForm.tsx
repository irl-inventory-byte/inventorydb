"use client";

import { phoneLocation } from "./photo-location";
import { useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { uploadItemPhoto } from "../ifo-trips/actions";
import t from "../ifo-trips/trip.module.css";
import { shrinkInputPhoto } from "../shrink-photo";

/** One item photo upload. The photo is made smaller on the phone first, so it uploads on weak mobile data. */
export default function ItemPhotoForm({ tripId, k, replace }: { tripId: string; k: string; replace: boolean }) {
  const [preparing, setPreparing] = useState(false);
  const [ready, setReady] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState("");
  const located = useRef(false);
  const latitude = useRef<HTMLInputElement>(null);
  const longitude = useRef<HTMLInputElement>(null);
  return (
    <form action={uploadItemPhoto} className={t.photoForm} onSubmit={async e => {
      if (located.current) {
        located.current = false;
        return;
      }
      const submitter = (e.nativeEvent as SubmitEvent).submitter;
      if (submitter?.getAttribute("name") === "skipLocation") return;
      e.preventDefault();
      if (locating || preparing || !ready) return;
      const form = e.currentTarget;
      setError("");
      setLocating(true);
      try {
        const coords = await phoneLocation();
        if (!latitude.current || !longitude.current || !form.isConnected) return;
        latitude.current.value = String(coords.latitude);
        longitude.current.value = String(coords.longitude);
        located.current = true;
        form.requestSubmit();
      } catch (err) {
        setError((err as Error).message);
      } finally {
        located.current = false;
        setLocating(false);
      }
    }}>
      <input type="hidden" name="lat" ref={latitude} />
      <input type="hidden" name="lng" ref={longitude} />
      <input type="hidden" name="id" value={tripId} />
      <input type="hidden" name="key" value={k} />
      <input
        className={t.input}
        type="file"
        name="photo"
        accept="image/*"
        capture="environment"
        aria-disabled={locating || preparing}
        onClick={e => { if (locating || preparing) e.preventDefault(); }}
        required
        onChange={async (e) => {
          const input = e.currentTarget;
          setError("");
          setPreparing(true);
          await shrinkInputPhoto(input);
          setPreparing(false);
          setReady(!!input.files?.length);
        }}
      />
      {error && <p className={t.msgErr} role="alert">{error}</p>}
      <Submit disabled={locating || preparing || !ready} label={locating ? "Getting location…" : preparing ? "Preparing photo…" : error ? "Retry location & upload" : replace ? "Replace photo" : "Upload photo"} primary={!replace} allowSkip={!!error} />
    </form>
  );
}

function Submit({ disabled, label, primary, allowSkip }: { allowSkip: boolean; disabled: boolean; label: string; primary: boolean }) {
  const { pending } = useFormStatus();
  return (
    <>
    <button aria-live="polite" className={primary ? t.primary : t.light} type="submit" disabled={disabled || pending}>
      {pending ? "Uploading…" : label}
    </button>
    {allowSkip && <button type="submit" name="skipLocation" value="yes" className={t.light} disabled={disabled || pending}>Upload without location</button>}
    </>
  );
}
