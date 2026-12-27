import { canManageIfoTrips, IFO_TRAVEL_VIEWER } from "./ifo-trip";

type Login = { email?: string | null; viewOnly?: boolean };

/** Named reviewers get IFO data access, never a different login role. */
export function isIfoReviewer(user: Login) {
  const email = user.email?.trim().toLowerCase();
  return !!email && !user.viewOnly && (process.env.IFO_REVIEWER_EMAILS ?? "")
    .split(",").some(entry => entry.trim().toLowerCase() === email);
}

export function canAccessIfoRecords(user: Login) {
  return canManageIfoTrips(user) || isIfoReviewer(user);
}

export function allArrivalCities(user: Login & { role: string }) {
  return user.role === "admin" || isIfoReviewer(user);
}

// Page visibility only. Never use this check to authorize writes or downloads.
export function travelIfoTile(user: Login, href: string) {
  return ["/travel", "/ifo-trips", "/ifo-trips/arrivals"].includes(href) &&
    (isIfoReviewer(user) || user.email?.trim().toLowerCase() === IFO_TRAVEL_VIEWER);
}
