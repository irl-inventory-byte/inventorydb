import { google } from "googleapis";
import { googlePrivateKey } from "./google-key";
import { getSwitching } from "./store";

/**
 * QC dashboard data (user 2026-12-23): the QC team's "QUALITY CHECK TRACKER" Google Sheet, copied into the
 * database (tables qc_sheet_entries + qc_sheet_info, db/schema.sql) and refreshed from the sheet at most once a
 * minute. The sheet stays the source: each refresh replaces the whole copy.
 * Tabs used: Entries (one row per QC check), Operators (names, active flag), Cities (names), Settings (the fail
 * reason list, key "reasons"). Shift is never read (user: no shift anywhere).
 * Settings, optional: QC_SHEET_ID (default: the sheet the user shared). Shared with the service account as Viewer.
 */

const DEFAULT_SHEET_ID = "1BA-umjWiMJHsk3atuJkILNJsEZdJ65umoNFqXGAIpR4";
const REFRESH_MS = 60 * 1000;
const TIMEOUT_MS = 20000;

/**
 * One QC check: [day "YYYY-MM-DD", operator, city, IC number, "Pass" | "Fail", damaged, fail reasons "a, b",
 * comment, entered at "YYYY-MM-DDTHH:MM" (IST)].
 */
export type QcCheck = [string, string, string, string, string, boolean, string, string, string];

export interface QcSheetData {
  checks: QcCheck[];
  /** Active operators, in sheet order (shown even with no checks). */
  operators: string[];
  /** Every fail reason on the sheet's list. */
  reasons: string[];
  /** Last successful copy from the sheet (ISO), or "" if never. */
  syncedAt: string;
  /** Why the last refresh failed, if it did. */
  error?: string;
}

interface Parsed {
  rows: { id: string; day: string; operator: string; city: string; ic: string; result: string; damaged: boolean; reasons: string; comment: string; created: string }[];
  operators: string[];
  reasons: string[];
}

/** Turns the four tabs into named rows. Pure, so it can be checked without Google. */
export function parseQcSheet(entries: string[][], operators: string[][], cities: string[][], settings: string[][]): Parsed {
  const col = (head: string[] | undefined, name: string) => (head ?? []).findIndex((h) => String(h).trim().toLowerCase() === name);
  const cell = (r: string[], i: number) => (i >= 0 ? String(r[i] ?? "").trim() : "");

  const [oh, ...orows] = operators;
  const oId = col(oh, "id"), oName = col(oh, "name"), oActive = col(oh, "active");
  const opName = new Map<string, string>();
  const active: string[] = [];
  for (const r of orows) {
    const id = cell(r, oId), name = cell(r, oName);
    if (!id) continue;
    opName.set(id, name || id);
    if (cell(r, oActive).toLowerCase() !== "false" && name) active.push(name);
  }

  const [ch, ...crows] = cities;
  const cId = col(ch, "id"), cName = col(ch, "name");
  const cityName = new Map(crows.map((r) => [cell(r, cId), cell(r, cName)] as const).filter(([id]) => id));

  const [sh, ...srows] = settings;
  const sKey = col(sh, "key"), sVal = col(sh, "value");
  let reasons: string[] = [];
  const raw = srows.find((r) => cell(r, sKey) === "reasons");
  if (raw) {
    try {
      const list = JSON.parse(cell(raw, sVal));
      if (Array.isArray(list)) reasons = list.map(String);
    } catch {
      /* not a list: leave empty */
    }
  }

  const [eh, ...erows] = entries;
  const i = {
    id: col(eh, "id"), date: col(eh, "date"), op: col(eh, "op"), city: col(eh, "city"), ic: col(eh, "ic"),
    res: col(eh, "res"), dmg: col(eh, "dmg"), reason: col(eh, "reason"), cmt: col(eh, "cmt"), created: col(eh, "created"),
  };
  const rows: Parsed["rows"] = [];
  const seen = new Set<string>();
  for (const r of erows) {
    const id = cell(r, i.id);
    const day = cell(r, i.date);
    if (!id || seen.has(id) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) continue;
    seen.add(id);
    const op = cell(r, i.op), city = cell(r, i.city);
    const res = cell(r, i.res);
    rows.push({
      id,
      day,
      operator: opName.get(op) ?? (op ? `Unknown (${op})` : "Unknown"),
      city: cityName.get(city) || city || "Unknown",
      ic: cell(r, i.ic),
      result: /^pass/i.test(res) ? "Pass" : /^fail/i.test(res) ? "Fail" : res,
      damaged: cell(r, i.dmg).toLowerCase() === "true",
      reasons: cell(r, i.reason),
      comment: cell(r, i.cmt),
      created: cell(r, i.created),
    });
  }
  return { rows, operators: active, reasons };
}

function pool() {
  const p = getSwitching()?.pool;
  if (!p) throw new Error("The QC dashboard needs the Replit database (DATABASE_URL).");
  return p;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out reading the QC sheet (over ${ms / 1000}s).`)), ms)),
  ]);
}

async function fetchSheet(): Promise<Parsed> {
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: googlePrivateKey(),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const res = await withTimeout(
    google.sheets({ version: "v4", auth }).spreadsheets.values.batchGet({
      spreadsheetId: process.env.QC_SHEET_ID || DEFAULT_SHEET_ID,
      ranges: ["Entries", "Operators", "Cities", "Settings"],
    }),
    TIMEOUT_MS,
  );
  const [e, o, c, s] = (res.data.valueRanges ?? []).map((v) => (v.values ?? []) as string[][]);
  return parseQcSheet(e ?? [], o ?? [], c ?? [], s ?? []);
}

/** Reads the sheet and replaces the copy in one transaction (readers see the old or the new copy, never half). */
async function refresh(): Promise<void> {
  let parsed: Parsed;
  try {
    parsed = await fetchSheet();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[qc-sheet] Could not read the QC sheet:", message);
    await pool().query(
      `insert into qc_sheet_info (key, value, updated_at) values ('error', $1::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(message)],
    );
    return;
  }
  const client = await pool().connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('qc_sheet_refresh'))");
    await client.query("delete from qc_sheet_entries");
    const r = parsed.rows;
    if (r.length) {
      await client.query(
        `insert into qc_sheet_entries (id, day, operator, city, ic, result, damaged, reasons, comment, created)
         select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[], $8::text[], $9::text[], $10::text[])`,
        [
          r.map((x) => x.id), r.map((x) => x.day), r.map((x) => x.operator), r.map((x) => x.city), r.map((x) => x.ic),
          r.map((x) => x.result), r.map((x) => x.damaged), r.map((x) => x.reasons), r.map((x) => x.comment), r.map((x) => x.created),
        ],
      );
    }
    await client.query(
      `insert into qc_sheet_info (key, value, updated_at)
       values ('operators', $1::jsonb, now()), ('reasons', $2::jsonb, now()), ('synced', to_jsonb(now()), now()), ('error', 'null'::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(parsed.operators), JSON.stringify(parsed.reasons)],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    console.error("[qc-sheet] Could not save the QC sheet copy:", error);
  } finally {
    client.release();
  }
}

let inFlight: Promise<void> | undefined;
let lastTry = 0;

function refreshOnce(): Promise<void> {
  if (!inFlight) {
    lastTry = Date.now();
    inFlight = refresh().finally(() => {
      inFlight = undefined;
    });
  }
  return inFlight;
}

/**
 * The QC checks for the dashboard. Served from the database copy; when the copy is over a minute old it is
 * refreshed from the sheet in the background (the first ever load waits for it).
 */
export async function readQcSheet(): Promise<QcSheetData> {
  const info = async () => {
    const res = await pool().query<{ key: string; value: unknown }>("select key, value from qc_sheet_info");
    return new Map(res.rows.map((r) => [r.key, r.value]));
  };
  let meta = await info();
  const synced = typeof meta.get("synced") === "string" ? (meta.get("synced") as string) : "";
  if (!synced) {
    await refreshOnce();
    meta = await info();
  } else if (Date.now() - Date.parse(synced) > REFRESH_MS && Date.now() - lastTry > REFRESH_MS) {
    void refreshOnce();
  }
  const rows = await pool().query<{ day: string; operator: string; city: string; ic: string; result: string; damaged: boolean; reasons: string; comment: string; created: string }>(
    "select day, operator, city, ic, result, damaged, reasons, comment, created from qc_sheet_entries order by day desc, created desc",
  );
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const error = meta.get("error");
  return {
    checks: rows.rows.map((r) => [r.day, r.operator, r.city, r.ic, r.result, r.damaged, r.reasons, r.comment, r.created]),
    operators: list(meta.get("operators")),
    reasons: list(meta.get("reasons")),
    syncedAt: typeof meta.get("synced") === "string" ? (meta.get("synced") as string) : "",
    ...(typeof error === "string" && error ? { error } : {}),
  };
}
