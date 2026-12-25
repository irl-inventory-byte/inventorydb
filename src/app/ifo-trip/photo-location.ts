/** Request a fresh position only after the user taps the upload/check-in button. */
export async function phoneLocation() {
  if (!window.isSecureContext || !navigator.geolocation) {
    throw new Error("Open the HTTPS link directly in Safari or Chrome to share location.");
  }
  const locate = (high: boolean) => new Promise<GeolocationPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: high, timeout: high ? 12000 : 8000, maximumAge: high ? 0 : 30000,
    });
  });
  try {
    const position = await locate(true).catch(error => {
      if (error.code !== 2 && error.code !== 3) throw error;
      return locate(false);
    });
    return position.coords;
  } catch (error) {
    const code = (error as GeolocationPositionError)?.code;
    if (code === 1) throw new Error("Location blocked. Turn on Location Services and allow Location for this site in your browser settings, then retry.");
    if (code === 3) throw new Error("Location timed out. Move near a window or outdoors and retry.");
    throw new Error("Location unavailable. Check your phone’s Location Services and retry.");
  }
}
