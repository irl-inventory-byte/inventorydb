import { cleanCounts, modeOf, TRIP_ITEMS, type IfoTrip, type ItemCounts, type DeliveryStop, type StopCheck } from './ifo-trip';
import { SHARED_CITY } from './ifo-cities';
import { sameCity } from './booking-sheet';

export function readStops(fd: FormData, cities: string[], from: string, first: DeliveryStop) {
  const keys = fd.getAll('stop');
  if (!keys.length) return { stops: [], items: first.items, destination: first.city };
  if (keys.length >= cities.length || new Set(keys).size !== keys.length) throw Error('Check the delivery locations.');
  if ([from, first.city].includes(SHARED_CITY)) throw Error('Choose individual hubs for a multi-stop trip.');
  const stops = [first];
  const items = {...first.items};
  for (const key of keys) {
    if (typeof key !== 'string' || !/^\d{1,6}$/.test(key)) throw Error('Invalid delivery location.');
    const city = String(fd.get(`city_${key}`) ?? '');
    if (!cities.includes(city) || city === SHARED_CITY || sameCity(city,from) || stops.some(s => sameCity(s.city,city)))
      throw Error(`Choose a different active hub for stop ${stops.length + 1}.`);
    const counts = cleanCounts(k => fd.get(`stop_${key}_${k}`));
    if (!Object.keys(counts).length) throw Error(`Enter at least one item for ${city}.`);
    for (const [k,label] of TRIP_ITEMS) if (counts[k]) {
      const total = (items[k] ?? 0) + counts[k];
      if (total > 999) throw Error(`${label}: maximum 999 across the trip.`);
      items[k] = total;
    }
    stops.push({city,items:counts});
  }
  return {stops, items, destination:stops[stops.length-1].city};
}

export const routeLabel = (tr: IfoTrip) => tr.stops?.length ? tr.stops.map(s=>s.city).join(' → ') : tr.to_city;
export const arrivalKey = (tr: IfoTrip, index: number): 'arrived' | `stop_${number}` =>
  index < (tr.stops?.length ?? 0) - 1 ? `stop_${index+1}` : 'arrived';
export function arrivals(tr: IfoTrip) {
  const stops = tr.stops?.length ? tr.stops : [{city:tr.to_city,items:tr.items}];
  return stops.map((stop, i) => {
    const key = arrivalKey(tr, i);
    // Only the first leg can include a flight. Subsequent legs start at the preceding delivery.
    const fromCity = i === 0 ? tr.from_city : stops[i - 1].city;
    const departure = i === 0 ? tr.checkins.left_hub : tr.checkins[`depart_${i}`];
    const hubEta = i === 0 && modeOf(tr) === 'flight' ? tr.checkins.landed?.eta_at : departure?.eta_at;
    return {...stop, key, number:i+1, photo:tr.checkins[key], fromCity, hubEta, departedAt:departure?.at};
  });
}

/** Keep delivery keys stable. Never ask for a missing departure after a later arrival was saved. */
export function hubSteps(tr: IfoTrip) {
  const stops = arrivals(tr);
  return stops.flatMap((stop, i) => {
    const next = stops[i+1];
    const reach = {...stop, key:tr.stop_key ?? stop.key, departure:false, nextCity:next?.city};
    const key = `depart_${tr.stop_number ?? stop.number}` as const;
    const photo = tr.checkins[key];
    if (!photo && (!next || next.photo)) return [reach];
    return [reach, {...reach, key, photo, departure:true}];
  });
}

export function hubPhotos(tr: IfoTrip) {
  return hubSteps(tr).flatMap(({key, city, photo, departure}) => photo?.photo
    ? [{slot:key, photo, url:photo.photo, label:`${departure ? "Left" : "Reached"} ${city} hub`}]
    : []);
}

export function itemText(items: ItemCounts) {
  return TRIP_ITEMS.filter(([k])=>items[k]).map(([k,l])=>`${l}: ${items[k]}`).join(' · ');
}

// A hub sees one delivery. Never substitute a different stop's check-in or result.
export function deliveries(tr: IfoTrip): IfoTrip[] {
  if (!tr.stops?.length) return [tr];
  return arrivals(tr).map(({city,items,key,photo,number,fromCity,hubEta,departedAt})=>{
    const check = tr.stop_results?.[key];
    const {left_hub,airport,landed} = tr.checkins;
    const departure = `depart_${number}` as const;
    const photos = Object.fromEntries(Object.entries(tr.photos ?? {}).filter(([slot]) =>
      slot.startsWith('other_') || Object.hasOwn(items,slot)));
    return {...tr, photos, stop_key:key, stop_number:number, from_city:fromCity, to_city:city, items, stops:[], stop_results:{},
      // Share only the inbound timing, not another hub's departure photo or location.
      inbound: number > 1 ? {departedAt, hubEta} : undefined,
      checkins:{left_hub,airport,landed,arrived:photo,
        ...(tr.checkins[departure] ? {[departure]:tr.checkins[departure]} : {})}, received:check?.received ?? {},
      received_at:check?.received_at ?? '',received_note:check?.received_note ?? '',
      received_by:check?.received_by ?? '',result:check?.result ?? ''};
  });
}

export function overallCheck(checks: StopCheck[]): StopCheck {
  const received: ItemCounts = {};
  for (const check of checks) for (const [k] of TRIP_ITEMS) if (check.received[k])
    received[k] = (received[k] ?? 0) + check.received[k];
  return {received, result:checks.some(c=>c.result==='short')?'short':'ok',
    received_by:checks.map(c=>c.received_by).join(', '), received_at:checks.map(c=>c.received_at).sort().at(-1)!,
    received_note:checks.map(c=>c.received_note).filter(Boolean).join('; ')};
}
