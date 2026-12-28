import type { PhotoLocation } from "@/lib/ifo-trip";

export default function PhotoLocationLink({ location }: { location?: PhotoLocation | null }) {
  if (location === undefined) return null; // Older uploads and receipts.
  if (!location) return <small>No location</small>;
  return <span>{location.area && <>{location.area} · </>}<a href={`https://www.google.com/maps/search/?api=1&query=${location.lat},${location.lng}`} target="_blank" rel="noreferrer">View location</a></span>;
}
