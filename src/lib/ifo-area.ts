import type { PhotoLocation } from './ifo-trip';
import { photonTurn } from './route-time';

// Share the preview lookup with the upload. Never send photos or exact GPS to the map provider.
const areas = new Map<string, { expires: number; result: Promise<string | undefined> }>();

function place(value: unknown) {
  if (typeof value !== 'string') return;
  const name = value.trim().replace(/\s+/g, ' ');
  if (/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .’'()&-]{0,63}$/u.test(name)) return name;
}

async function lookup(query: string) {
  try {
    const response = await photonTurn(() => fetch(`https://photon.komoot.io/reverse?${query}`, {
      headers: {'User-Agent':'IRL-Inventory/1.0 (IFO trip area)'}, signal:AbortSignal.timeout(3500), cache:'no-store',
    }));
    if (!response.ok) throw new Error();
    const p = (await response.json())?.features?.[0]?.properties;
    if (!p) return;
    const area = [p.neighbourhood,p.suburb,p.district,p.locality,p.village,p.town,p.city].map(place).find(Boolean);
    const region = [p.city,p.county,p.state].map(place).find(name => name && name !== area);
    if (!area) return;
    return region && area.length + region.length <= 35 ? `${area}, ${region}` : area;
  } catch {
    console.warn({event:'ifo_area_unavailable'});
    return undefined;
  }
}

export function photoArea({lat,lng}: PhotoLocation) {
  const query = new URLSearchParams({lat:lat.toFixed(3),lon:lng.toFixed(3),lang:'en',limit:'1'}).toString();
  const cached = areas.get(query);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (areas.size >= 1000) areas.delete(areas.keys().next().value!);
  const entry = {expires:Date.now()+86400000, result:lookup(query)};
  areas.set(query,entry);
  entry.result.then(name => { if (!name) entry.expires = Date.now()+30000; });
  return entry.result;
}
