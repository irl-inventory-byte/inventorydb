import { liveFix, onLiveFix } from "./live-location";

/** Request a fresh position when a new photo is taken or selected. */
export async function phoneLocation() {
  if (!window.isSecureContext || !navigator.geolocation) {
    throw new Error("Open the HTTPS link directly in Safari or Chrome to share location.");
  }
  const fix = liveFix();
  if (fix) return fix;
  const locate = (high: boolean) => new Promise<GeolocationPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: high, timeout: high ? 12000 : 8000, maximumAge: 0,
    });
  });
  let unsubscribe: (() => void) | undefined;
  try {
    // Use the first fresh fix, including one delivered by the live watcher on camera return.
    return await new Promise<GeolocationCoordinates>((resolve, reject) => {
      unsubscribe = onLiveFix(resolve);
      let primaryFailed = false;
      let fallbackFailed = false;
      let approximate: GeolocationPosition | undefined;
      locate(true).then(position => resolve(position.coords), error => {
        primaryFailed = true;
        if (fallbackFailed || (error.code !== 2 && error.code !== 3)) reject(error);
        else if (approximate) resolve(approximate.coords);
      });
      locate(false).then(position => {
        if (!primaryFailed && position.coords.accuracy > 100) approximate = position;
        else resolve(position.coords);
      }, error => {
        fallbackFailed = true;
        if (primaryFailed || error.code === 1) reject(error);
      });
    });
  } catch (error) {
    const code = (error as GeolocationPositionError)?.code;
    if (code === 1) throw new Error("Location blocked. Turn on Location Services and allow Location for this site in your browser settings, then retry.");
    if (code === 3) throw new Error("Location timed out. Move near a window or outdoors and retry.");
    throw new Error("Location unavailable. Check your phone’s Location Services and retry.");
  } finally {
    unsubscribe?.();
  }
}
