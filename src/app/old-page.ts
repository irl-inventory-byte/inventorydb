import { unstable_isUnrecognizedActionError } from "next/navigation";

const RELOAD_KEY = "reloadedForNewVersion";

/**
 * A page opened before a Publish still calls the old build's server functions (sheet lookups, checks).
 * Those calls fail with "Server Action … not found", which the add forms used to show as "could not read
 * the sheet". When that happens, reload once (at most once a minute) so the page gets the new version.
 * Returns true when the error was this case.
 */
export function reloadIfOldPage(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  const old = unstable_isUnrecognizedActionError(error) || /Server Action .* was not found|older or newer deployment/i.test(msg);
  if (!old || typeof window === "undefined") return false;
  const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
  if (Date.now() - last > 60_000) {
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    window.location.reload();
  }
  return true;
}
