import { sameCity } from './booking-sheet';

export const SHARED_CITY = 'Pune and Kolhapur';
export const SHARED_HUBS = ['Pune', 'Kolhapur'];

// A shared trip is one record. Never use fuzzy matching to expand access to it.
export function includesHub(routeCity: string, hub: string) {
  return routeCity === hub || (routeCity === SHARED_CITY &&
    SHARED_HUBS.some(name => name.toLowerCase() === hub.trim().toLowerCase()));
}

export function destinationMatches(city: string, destination: string) {
  return destination === SHARED_CITY ? includesHub(destination, city) : sameCity(city, destination);
}
