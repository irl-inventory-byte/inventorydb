"use client";

import { useEffect, useRef, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { previewPhotoArea } from '../ifo-trips/actions';
import { liveFix } from './live-location';
import { phoneLocation } from './photo-location';
import { shrinkInputPhoto } from '../shrink-photo';
import { photoStamp, photoTime, stampSvg } from '@/lib/ifo-stamp';
import { parsePhotoLocation, type PhotoLocation } from '@/lib/ifo-trip';
import t from '../ifo-trips/trip.module.css';

// Reuse only an area label for consecutive photos, never the phone coordinates.
let recentArea: { key: string; name: string; until: number } | undefined;

let lookingUp: { key: string; result: Promise<string | undefined> } | undefined;

function areaFor(key: string) {
  if (recentArea?.key === key && recentArea.until > Date.now()) return Promise.resolve(recentArea.name);
  if (lookingUp?.key === key) return lookingUp.result;
  const [lat, lng] = key.split(',');
  const result = previewPhotoArea(lat, lng).then(area => {
    if (area) recentArea = {key, name:area, until:Date.now()+60_000};
    return area;
  }).catch(() => undefined).finally(() => {
    if (lookingUp?.key === key) lookingUp = undefined;
  });
  lookingUp = {key, result};
  return result;
}

function prepareArea() {
  const gps = liveFix();
  if (gps) void areaFor(`${gps.latitude.toFixed(3)},${gps.longitude.toFixed(3)}`);
}

type Stamp = { at: number; location: PhotoLocation };

export default function StampedPhotoField({ button, secondary = false }: { button: string; secondary?: boolean }) {
  const { pending } = useFormStatus();
  const [url, setUrl] = useState('');
  const [stamp, setStamp] = useState<Stamp>();
  const [captured, setCaptured] = useState<number>();
  const [resizing, setResizing] = useState(false);
  const generation = useRef(0);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  useEffect(() => {
    const form = input.current?.form;
    const requests = generation;
    function clear() { generation.current++; setCaptured(undefined); setResizing(false); setStamp(undefined); setUrl(''); setError(''); }
    form?.addEventListener('reset', clear);
    return () => { requests.current++; form?.removeEventListener('reset', clear); };
  }, []);

  function prepare() {
    const field = input.current;
    const file = field?.files?.[0];
    const id = ++generation.current;
    const at = Date.now();
    setStamp(undefined);
    setError('');
    setCaptured(file ? at : undefined);
    setUrl(file ? URL.createObjectURL(file) : '');
    if (!field || !file) return;
    setResizing(true);
    void locate(id, at);
    // Show the original immediately. Swap in the smaller file to release the camera image.
    void shrinkInputPhoto(field).then(() => {
      const small = field.files?.[0];
      if (id === generation.current && small && small !== file) setUrl(URL.createObjectURL(small));
    }).catch(() => {
      if (id === generation.current) setError('Select the photo again.');
    }).finally(() => {
      if (id === generation.current) setResizing(false);
    });
  }

  async function locate(id: number, at: number) {
    setError('');
    try {
      const gps = await phoneLocation();
      if (id !== generation.current) return;
      const lat = gps.latitude.toFixed(7);
      const lng = gps.longitude.toFixed(7);
      const location = parsePhotoLocation(lat, lng);
      if (!location) throw new Error('GPS coordinates are required. Turn on location and retry.');
      const key = `${location.lat.toFixed(3)},${location.lng.toFixed(3)}`;
      if (recentArea?.key === key && recentArea.until > Date.now()) {
        setStamp({at, location:{...location, area:recentArea.name}});
        return;
      }
      setStamp({at, location:{...location, area:'Looking up area…'}});
      const area = await areaFor(key);
      if (id !== generation.current) return;
      setStamp({at, location:{...location, area}});
    } catch (err) {
      if (id === generation.current) setError(err instanceof Error ? err.message : 'Could not locate photo. Try again.');
    }
  }
  const time = captured && photoTime(captured);
  const text = stamp && photoStamp(stamp.at, stamp.location);
  return <>
    <label className={t.label}>Photo
      <input ref={input} className={t.input} type="file" name="photo" accept="image/*" capture="environment"
        disabled={resizing || pending} required onClick={prepareArea} onChange={prepare} />
    </label>
    {time && !stamp && <small role="status">{time.day} · {time.time} IST{!error && ' · Getting GPS…'}</small>}
    {resizing && stamp && <small role="status">Preparing photo…</small>}
    {url && <div className={t.stampPreview}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="Selected trip photo" />
      {stamp && text && <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(stampSvg(stamp.at,stamp.location).svg)}`}
          alt={`${text.day}, ${text.time} IST, ${stamp.location.area ?? 'Area unavailable'}, ${text.position}`} />
      </>}
    </div>}
    {stamp && text && <>
      <input type="hidden" name="lat" value={stamp.location.lat.toFixed(7)} />
      <input type="hidden" name="lng" value={stamp.location.lng.toFixed(7)} />
      <input type="hidden" name="photoAt" value={stamp.at} />
      <small>{text.day} · {text.time} IST<br /><strong>{stamp.location.area ?? 'Area unavailable'}</strong><br />{text.position}<br />
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a></small>
    </>}
    {error && <><p className={t.msgErr} role="alert">{error}</p>
      {!stamp && captured && <button className={t.light} type="button" disabled={pending || resizing}
        onClick={() => locate(++generation.current, captured)}>Retry location</button>}</>}
    <button className={secondary ? t.light : t.primary} type="submit" disabled={!stamp || resizing || !!error || pending}>
      {pending ? 'Uploading…' : button}
    </button>
  </>;
}
