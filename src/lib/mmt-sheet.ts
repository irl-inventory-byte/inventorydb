import { google } from "googleapis";
import { googlePrivateKey } from "./google-key";
import { readMmt, type MmtRow } from "./mmt";

/**
 * Reads the "MMT Bookings" tab of the Travel Desk Expenses Google Sheet for the Travel Desk dashboard.
 * Settings, both optional:
 *   MMT_SHEET_ID   the sheet's ID (default: the sheet the travel desk shared, 2026-12-18)
 *   MMT_SHEET_TAB  the tab (default "MMT Bookings")
 * The sheet is shared with GOOGLE_SERVICE_ACCOUNT_EMAIL as Viewer. Read at most once a minute, so a row
 * added to the sheet shows on the dashboard within about a minute.
 */

const DEFAULT_SHEET_ID = "1gpsQjR7mIG1VV6bX5sYtKuJshWnxzNAnl2I3fp6nqnA";
const DEFAULT_TAB = "MMT Bookings";
const TTL_MS = 60 * 1000;
const TIMEOUT_MS = 15000;

export interface MmtSheet {
  rows: MmtRow[];
  /** SL numbers of rows with an amount but no date: left out of every number. */
  undated: string[];
  /** When the sheet was read (ms). */
  readAt: number;
  error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out reading the MMT sheet (over ${ms / 1000}s).`)), ms)),
  ]);
}

async function fetchSheet(): Promise<MmtSheet> {
  try {
    const auth = new google.auth.JWT({
      email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      key: googlePrivateKey(),
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    const sheets = google.sheets({ version: "v4", auth });
    const tab = process.env.MMT_SHEET_TAB || DEFAULT_TAB;
    const res = await withTimeout(
      sheets.spreadsheets.values.get({
        spreadsheetId: process.env.MMT_SHEET_ID || DEFAULT_SHEET_ID,
        range: `'${tab.replace(/'/g, "''")}'!A:N`,
      }),
      TIMEOUT_MS,
    );
    return { ...readMmt((res.data.values ?? []) as string[][]), readAt: Date.now() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[mmt-sheet] Could not read the MMT sheet:", message);
    return { rows: [], undated: [], readAt: Date.now(), error: message };
  }
}

// Instrumentation and the route can be bundled separately in production.
const shared = globalThis as typeof globalThis & {
  __inventoryMmt?: { cache?: MmtSheet; inFlight?: Promise<MmtSheet> };
};
const state = shared.__inventoryMmt ??= {};

/**
 * The MMT bookings, read at most once a minute. If a read fails, the last good copy is kept (with the error).
 * An older copy is shown at once and the sheet re-read in the background (user 2026-12-21: site slow; the
 * Google read took up to ~2.5 s), so only the very first visit after a restart waits for Google.
 */
export async function readMmtSheet(): Promise<MmtSheet> {
  const { cache } = state;
  if (cache && Date.now() - cache.readAt < TTL_MS) return cache;
  const inFlight = state.inFlight ??= fetchSheet()
    .then((d) => {
      if (!d.error) state.cache = d;
      return d;
    })
    .finally(() => {
      delete state.inFlight;
    });
  if (cache) {
    inFlight.catch(() => undefined);
    return cache;
  }
  // No copy yet (first visit after a restart): wait for this read.
  return inFlight;
}
