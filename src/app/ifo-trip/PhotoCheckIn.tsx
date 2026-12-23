"use client";

import { useRef, useState } from "react";
import { checkIn } from "../ifo-trips/actions";
import t from "../ifo-trips/trip.module.css";
import { shrinkInputPhoto } from "../shrink-photo";

/**
 * One photo check-in: the phone camera for the photo, and the browser's location added on its own before
 * the form is sent. Without a location the form isn't sent (the server checks too).
 */
export default function PhotoCheckIn({ tripId, step, button }: { tripId: string; step: string; button: string }) {
  const form = useRef<HTMLFormElement>(null);
  const lat = useRef<HTMLInputElement>(null);
  const lng = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasPhoto, setHasPhoto] = useState(false);

  const send = () => {
    setMsg("");
    if (!("geolocation" in navigator)) {
      setMsg("This browser can't share your location. Use your phone's browser.");
      return;
    }
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (lat.current) lat.current.value = String(pos.coords.latitude);
        if (lng.current) lng.current.value = String(pos.coords.longitude);
        form.current?.requestSubmit();
      },
      () => {
        setBusy(false);
        setMsg("Location is off or blocked. Allow location for this site in your browser settings, then try again.");
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 },
    );
  };

  return (
    <form ref={form} action={checkIn} style={{ marginTop: 8 }}>
      <input type="hidden" name="id" value={tripId} />
      <input type="hidden" name="step" value={step} />
      <input ref={lat} type="hidden" name="lat" defaultValue="" />
      <input ref={lng} type="hidden" name="lng" defaultValue="" />
      <label className={t.label}>
        Photo
        <input className={t.input} type="file" name="photo" accept="image/*" capture="environment" required onChange={async (e) => {
          // Smaller photo first, so it uploads on weak mobile data.
          const input = e.currentTarget;
          setHasPhoto(false);
          await shrinkInputPhoto(input);
          setHasPhoto(!!input.files?.length);
        }} />
      </label>
      <div style={{ marginTop: 10 }}>
        <button className={t.primary} type="button" disabled={!hasPhoto || busy} onClick={send}>
          {busy ? "Saving…" : button}
        </button>
      </div>
      <p className={t.warnNote} style={{ color: "inherit", opacity: 0.7 }}>
        Your location is added automatically when you save.
      </p>
      {msg && <p className={t.msgErr}>{msg}</p>}
    </form>
  );
}
