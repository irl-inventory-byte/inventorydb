import { CachedBackend } from "./cached";
import { MemoryBackend } from "./memory";
import { SheetsBackend } from "./sheets";
import { Store } from "./store";
import { SupabaseBackend } from "./supabase";
import { createPool, PostgresBackend } from "./postgres";
import { SwitchingBackend } from "./switching";
import { viewOnlyGuard } from "./view-only";
import { demoPrivacyGuard } from "./demo-privacy";

export { Store } from "./store";

function create(): Store {
  if (process.env.STORE === "supabase") {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (!url || !key) {
      throw new Error("STORE=supabase needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY)");
    }
    const supabase = new SupabaseBackend({ url, key });
    // With Replit's database available, reads and writes go to whichever of the two is in use (Supabase until
    // an admin switches over on /admin/database-move; see switching.ts and move.ts).
    let inner: SupabaseBackend | SwitchingBackend = supabase;
    if (process.env.DATABASE_URL) {
      const pool = createPool(process.env.DATABASE_URL);
      g.__switching = new SwitchingBackend(supabase, new PostgresBackend(pool), pool);
      inner = g.__switching;
    }
    // Same short cache as Sheets: one page reads each table once instead of several times.
    const cached = new CachedBackend(inner);
    if (g.__switching) g.__switching.onSwitch = () => cached.clearAll();
    // Production: refresh kept tables every minute in the background, so nobody waits for Supabase after
    // a quiet spell (see CachedBackend.keepWarm).
    if (process.env.NODE_ENV === "production") cached.keepWarm();
    return new Store(viewOnlyGuard(demoPrivacyGuard(cached)));
  }
  if (process.env.STORE === "sheets") {
    const { SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY } = process.env;
    if (!SHEET_ID || !GOOGLE_SERVICE_ACCOUNT_EMAIL || !GOOGLE_PRIVATE_KEY) {
      throw new Error(
        "STORE=sheets needs SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY",
      );
    }
    // CachedBackend: each tab is downloaded once and reused for a few seconds, so a page or a send does
    // not hit Google's per-minute read limit (see cached.ts).
    return new Store(
      new CachedBackend(
        new SheetsBackend({
          spreadsheetId: SHEET_ID,
          clientEmail: GOOGLE_SERVICE_ACCOUNT_EMAIL,
          privateKey: GOOGLE_PRIVATE_KEY,
        }),
      ),
    );
  }
  return new Store(new MemoryBackend());
}

// One store per server process, kept across hot reloads in development.
const g = globalThis as unknown as { __store?: Store; __switching?: SwitchingBackend };

export function getStore(): Store {
  return (g.__store ??= create());
}

/** The Supabase ↔ Replit database switch, when Replit's database is available (for the move screen). */
export function getSwitching(): SwitchingBackend | undefined {
  getStore();
  return g.__switching;
}