// Keep a single recent fix in this tab, never a trail. Stop requests while hidden.
export const FIX_MS = 5000;
let latest: GeolocationPosition | undefined;
const listeners = new Set<(coords: GeolocationCoordinates) => void>();

export function onLiveFix(listener: (coords: GeolocationCoordinates) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function liveFix() {
  if (!latest || document.hidden) return;
  const age = Date.now() - latest.timestamp;
  if (age >= 0 && age <= FIX_MS && latest.coords.accuracy <= 100) return latest.coords;
}

export function watchTripLocation(status: (message: string) => void) {
  const geo = navigator.geolocation;
  if (!window.isSecureContext || !geo?.watchPosition) {
    status('Live GPS unavailable. Open the secure link in your phone browser.');
    return;
  }
  let watch: number | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  function pause() {
    generation++;
    clearTimeout(refresh);
    if (watch !== undefined) geo.clearWatch(watch);
    watch = undefined;
  }
  function clear() {
    pause();
    clearTimeout(expiry);
    latest = undefined;
  }
  function sync() {
    // Native cameras briefly hide the page. Keep only the remainder of the five-second window.
    if (document.hidden) return pause();
    if (watch !== undefined) return;
    status(liveFix() ? 'Live GPS on for trip photos' : 'Getting live GPS for trip photos…');
    const current = ++generation;
    const active = () => current === generation && !document.hidden;
    function failed(error: GeolocationPositionError) {
      if (!active()) return;
      if (error.code === 1) {
        clear();
        status('GPS blocked. Allow location for this site and reload.');
      } else if (!liveFix()) status('Waiting for GPS signal…');
    }
    function receive(position: GeolocationPosition) {
      if (!active() || (latest && latest.timestamp > position.timestamp)) return;
      const {latitude, longitude} = position.coords;
      if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) || (!latitude && !longitude)) {
        latest = undefined;
        status('Waiting for valid GPS coordinates…');
        return;
      }
      latest = position;
      clearTimeout(expiry);
      const remaining = FIX_MS - (Date.now() - position.timestamp);
      expiry = setTimeout(() => {
        latest = undefined;
        if (!document.hidden) status('Refreshing live GPS…');
      }, Math.max(0, remaining));
      const fix = liveFix();
      if (!fix) return;
      status('Live GPS on for trip photos');
      for (const notify of listeners) notify(fix);
      // watchPosition can go quiet when stationary. Refresh before the cached fix expires.
      clearTimeout(refresh);
      refresh = setTimeout(() => {
        if (active()) geo.getCurrentPosition(receive, failed, {enableHighAccuracy:true, maximumAge:0, timeout:5000});
      }, Math.max(0, remaining - 1500));
    }
    watch = geo.watchPosition(receive, failed, {enableHighAccuracy:true, maximumAge:FIX_MS, timeout:12000});
  }
  document.addEventListener('visibilitychange',sync);
  window.addEventListener('pagehide',clear);
  window.addEventListener('pageshow',sync);
  sync();
  return () => {
    document.removeEventListener('visibilitychange',sync);
    window.removeEventListener('pagehide',clear);
    window.removeEventListener('pageshow',sync);
    clear();
  };
}
