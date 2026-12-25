import { google } from "googleapis";
import { googlePrivateKey } from "./google-key";

// The actual tab name includes a trailing space. Read only the five requested columns.
const ranges = ["'Master tracker '!A:B", "'Master tracker '!F:H"];
const headers = ["serial number", "part name", "threshold", "moq", "last update"];

export function hardwareRows(left: unknown[][], right: unknown[][]) {
  const cell = (value: unknown) => {
    if (value == null) return "";
    if (typeof value !== "string" && typeof value !== "number") throw new Error("Invalid sheet cell");
    return String(value);
  };
  const rows = Array.from({ length: Math.max(left.length, right.length) }, (_, i) =>
    [left[i]?.[0], left[i]?.[1], right[i]?.[0], right[i]?.[1], right[i]?.[2]].map(cell));
  if (headers.some((key, i) => rows[0]?.[i].trim().toLowerCase() !== key)) throw new Error("Unexpected sheet layout");
  return rows.slice(1).filter(row => row.some(value => value.trim()));
}

async function fetchItems() {
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: googlePrivateKey(),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  const { data } = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: "1jRR-QLjGKOS8mX_0S3iyTXvwHdODJJ86Zu1BN6B5yYc",
    ranges, valueRenderOption: "FORMATTED_VALUE",
  }, { timeout: 10000, retry: false });
  const [left, right] = data.valueRanges ?? [];
  return hardwareRows(left?.values ?? [], right?.values ?? []);
}

type Result = { rows: string[][]; failed: boolean };
let cache: Result | undefined;
let expires = 0;
let loading: Promise<Result> | undefined;
export async function readHardwareItems(): Promise<Result> {
  if (cache && Date.now() < expires) return cache;
  if (!loading) {
    expires = Date.now() + 55000;
    loading = fetchItems().then(rows => ({ rows, failed: false })).catch((error: unknown) => {
      const status = (error as { response?: { status?: number } })?.response?.status;
      console.error(JSON.stringify({ event: "hardware_sheet_read_failed", status: status ?? "read_or_layout" }));
      return { rows: [], failed: true };
    }).then(result => (cache = result)).finally(() => { loading = undefined; });
  }
  return loading;
}
