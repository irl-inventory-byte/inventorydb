// Checks that db/schema.sql can be re-applied safely, the way every merge (scripts/post-merge.sh) and
// `npm run db:schema` (scripts/apply-schema.mts) re-apply it to databases that already have the tables:
//   1. on an empty scratch database, applied twice (the second run must change nothing and not fail);
//   2. on scratch databases built from each of the last few distinct committed versions of schema.sql, applied
//      once (an upgrade). The published database and older task forks can be several versions behind, and a
//      change may depend on an intermediate version's columns or indexes, so one version back is not enough.
//      Before the upgrade each of them is seeded with a sample of real rows copied from DATABASE_URL's tables (up
//      to SEED_ROWS per table), so a new not-null / unique / check constraint or unique index that existing data
//      breaks fails here instead of during post-merge; the failing statement is then named by replaying the file
//      statement by statement (psql's error names its line itself).
// Those applies are one multi-statement query, i.e. one transaction (like apply-schema.mts), so "create index
// concurrently" or a non-idempotent statement ("create table" without "if not exists", an "add column" that
// already exists) fails here.
// Both are then repeated exactly the way scripts/post-merge.sh applies the file: psql -1 -v ON_ERROR_STOP=1 -f, i.e.
// through psql's own statement splitting and meta-command handling, as one transaction (a failure part-way through
// rolls back the whole file instead of leaving a half-upgraded database). The psql upgrade database is then applied
// once more (the next merge must also succeed on the upgraded database). post-merge.sh's psql settings (lock and
// statement timeouts) must match PSQL_SETTINGS, and a re-apply while a save holds "events" must time out quickly.
// The scratch databases live next to DATABASE_URL's database and are dropped afterwards (skipped without one).
// Versions (see previousSchemas): SCHEMA_BASE_REF=<git ref> when given; the version the published app runs (schema.sql
// at the last "Published your App" commit); the version last applied to DATABASE_URL's database (its schema_applied
// row, recorded by post-merge.sh / apply-schema.mts); and the newest SCHEMA_BASE_DEPTH (default 4) distinct earlier
// versions in git history.
// Each older-version database also gets known rows (after the copied sample) before the upgrade: realistic items, a
// handover batch of events, a receipt edit and an acknowledgment for that batch, plus one row of generic marker values
// in every other table that version has (people, users, qc_checks, travel_bookings, settings, ...), except the
// app-maintained summary tables in SUMMARY_TABLES (rebuilt from events by the app, so an upgrade may refill them).
// Afterwards every seeded row must still be there with every column it had unchanged, and readable through the
// current schema (select * of the current columns). So an upgrade that drops, rewrites or truncates existing data in
// any user-data table fails here, not only one that errors.
// The app-kept summary tables of that handover (receipts, movement totals and their copies, FO check-outs and field
// usage, per-item latest events, rig board) are filled too, with the rows the app's own rebuild code writes for it,
// and their state rows marked built; after the upgrade each one must either still hold exactly those rows or be
// marked for rebuild by its state row (gen / built_gen and the other flags), so an upgrade can't leave receipts or
// counts wrong for existing handovers while the app still trusts them.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const file = fileURLToPath(new URL("../db/schema.sql", import.meta.url));
const current = readFileSync(file, "utf8");

if (!process.env.DATABASE_URL) {
  console.log("check-schema: skipped (no DATABASE_URL)");
  process.exit(0);
}

function git(args: string[], cwd = dirname(file)): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

type Base = { ref: string; sql: string };

/** The last "Published your App" commit (Replit makes one on every Publish), or null if there is none in history. */
function publishedCommit(top: string): string | null {
  const out = git(["log", "-1", "--format=%H", "--grep=^Published your App$", "HEAD"], top).trim();
  return out || null;
}

/**
 * The newest version of schema.sql recorded in this database's schema_applied table (written by post-merge.sh and
 * apply-schema.mts whenever they apply it), or null when the table is missing or empty. Prefers the committed file
 * at the recorded commit when its hash matches; otherwise uses the text stored in the row.
 */
async function recordedSchema(top: string, path: string): Promise<Base | null> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ sha256: string; git_commit: string; schema_sql: string }>(
      "select sha256, git_commit, schema_sql from schema_applied order by last_applied_at desc limit 1",
    );
    if (!rows.length) return null;
    const { sha256, git_commit, schema_sql } = rows[0];
    const label = `recorded ${git_commit ? git_commit.slice(0, 12) : "(no commit)"}, sha256 ${sha256.slice(0, 12)}`;
    if (git_commit) {
      try {
        const sql = git(["show", `${git_commit}:${path}`], top);
        if (createHash("sha256").update(sql).digest("hex") === sha256) return { ref: label, sql };
      } catch {
        // commit not in this checkout's history: use the stored text
      }
    }
    return { ref: label, sql: schema_sql };
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return null; // schema_applied not created yet
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Earlier versions of schema.sql to upgrade from (each distinct content once, in this order):
 *   1. SCHEMA_BASE_REF=<git ref>, if set;
 *   2. the version the published app runs: schema.sql at the last "Published your App" commit (Publish copies the
 *      dev database's tables to production, and the dev database had that commit's schema applied by post-merge.sh);
 *   3. the version last applied to this database (DATABASE_URL), as recorded in its schema_applied table;
 *   4. the newest SCHEMA_BASE_DEPTH (default 4) distinct versions in history that differ from the current file.
 */
async function previousSchemas(): Promise<Base[]> {
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  const path = relative(top, file);
  const depthEnv = process.env.SCHEMA_BASE_DEPTH;
  const depth = depthEnv === undefined || depthEnv === "" ? 4 : Number(depthEnv);
  if (!Number.isInteger(depth) || depth < 0) throw new Error(`SCHEMA_BASE_DEPTH must be a whole number >= 0, got "${depthEnv}"`);
  const out: Base[] = [];
  const seen = new Set<string>([current]);
  const add = (base: Base, what: string) => {
    if (base.sql === current || (base.sql.trimEnd() === current.trimEnd())) {
      console.log(`check-schema: ${what} (${base.ref}) has the same schema.sql as now; nothing to upgrade from it`);
    } else if (seen.has(base.sql)) {
      console.log(`check-schema: ${what} (${base.ref}) is already covered by an earlier base`);
    } else {
      seen.add(base.sql);
      out.push(base);
    }
  };

  const explicit = process.env.SCHEMA_BASE_REF;
  if (explicit) add({ ref: explicit, sql: git(["show", `${explicit}:${path}`], top) }, "SCHEMA_BASE_REF");

  const published = publishedCommit(top);
  if (!published) {
    console.log('check-schema: no "Published your App" commit in history; the published version is not checked separately');
  } else {
    let sql: string | null = null;
    try {
      sql = git(["show", `${published}:${path}`], top);
    } catch {
      console.log(`check-schema: ${path} did not exist at the published commit ${published.slice(0, 12)}`);
    }
    if (sql !== null) add({ ref: `published app ${published.slice(0, 12)}`, sql }, "the published app's version");
  }

  const recorded = await recordedSchema(top, path);
  if (!recorded) console.log("check-schema: this database has no recorded schema version yet (schema_applied is missing or empty)");
  else add(recorded, "this database's recorded version");

  if (depth > 0) {
    const commits = git(["rev-list", "--max-count=200", "HEAD", "--", path], top).split("\n").filter(Boolean);
    let found = 0;
    for (const c of commits) {
      if (found >= depth) break;
      let sql: string;
      try {
        sql = git(["show", `${c}:${path}`], top);
      } catch {
        continue; // file deleted/absent in that commit
      }
      if (seen.has(sql)) continue;
      seen.add(sql);
      out.push({ ref: c.slice(0, 12), sql });
      found++;
    }
  }
  if (!out.length && depth > 0) throw new Error(`no earlier committed version of ${path} differs from the current file`);
  return out;
}

function urlFor(db: string): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${db}`;
  return u.toString();
}

const SEED_ROWS = 2000;

/** Splits schema.sql into statements (aware of quotes, comments and $tag$ bodies) with their starting lines. */
function splitStatements(sql: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let start = 0;
  let i = 0;
  const push = (end: number) => {
    const raw = sql.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    if (raw.trim()) out.push({ line: sql.slice(0, start + lead).split("\n").length, text: raw.trim() });
  };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      // a statement's text starts after leading comments
      if (!sql.slice(start, i).replace(/--[^\n]*\n?/g, "").trim()) start = i;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      i = j + 1;
    } else if (c === "$") {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        i = end < 0 ? sql.length : end + m[0].length;
      } else i++;
    } else if (c === ";") {
      push(i);
      i++;
      start = i;
    } else i++;
  }
  push(sql.length);
  return out;
}

/** Replays `sql` statement by statement inside a rolled-back transaction; returns the first failing statement. */
async function findFailingStatement(db: string, sql: string): Promise<string | null> {
  const client = new pg.Client({ connectionString: urlFor(db) });
  await client.connect();
  try {
    await client.query("set client_min_messages = warning");
    await client.query("begin");
    for (const st of splitStatements(sql)) {
      try {
        await client.query(st.text);
      } catch (err) {
        const e = err as Error & { detail?: string };
        const first = st.text.split("\n")[0];
        return `statement at line ${st.line} (${first.length > 120 ? first.slice(0, 117) + "..." : first}) fails on existing rows: ${e.message}${e.detail ? ` — ${e.detail}` : ""}`;
      }
    }
    return null;
  } finally {
    await client.query("rollback").catch(() => {});
    await client.end().catch(() => {});
  }
}
type Sample = Map<string, { cols: Set<string>; json: string; rows: number }>;

const COLS_SQL = `select c.table_name as t, c.column_name as col, c.is_identity = 'YES' as ident
                    from information_schema.columns c
                    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name
                   where c.table_schema = current_schema() and tb.table_type = 'BASE TABLE' and c.is_generated = 'NEVER'
                   order by c.table_name, c.ordinal_position`;
const qi = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Reads a sample of up to SEED_ROWS rows per table from the source database (DATABASE_URL); read only. */
async function sampleSource(source: pg.Client): Promise<Sample> {
  const cols = new Map<string, string[]>();
  for (const r of (await source.query(COLS_SQL)).rows) {
    if (!cols.has(r.t)) cols.set(r.t, []);
    cols.get(r.t)!.push(r.col);
  }
  const sample: Sample = new Map();
  for (const [t, list] of cols) {
    const est = Number((await source.query(`select reltuples from pg_class where oid = to_regclass($1)`, [qi(t)])).rows[0]?.reltuples ?? -1);
    // big tables: a cheap block sample instead of reading the whole table
    const from = est > SEED_ROWS * 20 ? `${qi(t)} tablesample system (${Math.min(100, (SEED_ROWS * 300) / est)})` : qi(t);
    const { rows } = await source.query(
      `select coalesce(json_agg(s), '[]')::text as j, count(*)::int as n from (select ${list.map(qi).join(", ")} from ${from} limit ${SEED_ROWS}) s`,
    );
    if (rows[0].n) sample.set(t, { cols: new Set(list), json: rows[0].j, rows: rows[0].n });
  }
  return sample;
}

/**
 * Copies the sample into a scratch database for every table both have, using only the columns both have
 * (generated columns skipped, identity sequences moved past the copied values). Rows the older schema itself
 * rejects skip that table (reported as a warning).
 */
async function seedInto(db: string, sample: Sample, label: string): Promise<{ rows: number; tables: number }> {
  const target = new pg.Client({ connectionString: urlFor(db) });
  await target.connect();
  let rows = 0;
  let tables = 0;
  try {
    await target.query("set client_min_messages = warning");
    const want = new Map<string, { col: string; ident: boolean }[]>();
    for (const r of (await target.query(COLS_SQL)).rows) {
      if (!sample.get(r.t)?.cols.has(r.col)) continue;
      if (!want.has(r.t)) want.set(r.t, []);
      want.get(r.t)!.push({ col: r.col, ident: r.ident });
    }
    for (const [t, cols] of want) {
      const s = sample.get(t)!;
      const list = cols.map((c) => qi(c.col)).join(", ");
      try {
        await target.query("begin");
        await target.query(`insert into ${qi(t)} (${list}) select ${list} from json_populate_recordset(null::${qi(t)}, $1::json)`, [s.json]);
        for (const c of cols.filter((c) => c.ident)) {
          await target.query(
            `select setval(pg_get_serial_sequence($1, $2), greatest(coalesce((select max(${qi(c.col)}) from ${qi(t)}), 0), 1))`,
            [qi(t), c.col],
          );
        }
        await target.query("commit");
        rows += s.rows;
        tables++;
      } catch (err) {
        await target.query("rollback").catch(() => {});
        console.warn(`check-schema: ${label}: not seeded, that schema rejects the copied ${t} rows: ${(err as Error).message}`);
      }
    }
  } finally {
    await target.end().catch(() => {});
  }
  return { rows, tables };
}

async function apply(db: string, sql: string, label: string): Promise<void> {
  const client = new pg.Client({ connectionString: urlFor(db) });
  await client.connect();
  try {
    await client.query("set client_min_messages = warning");
    await client.query(sql); // one multi-statement query: runs as a single transaction
  } catch (err) {
    const e = err as Error & { position?: string };
    let where = "";
    if (e.position) {
      const line = sql.slice(0, Number(e.position)).split("\n").length;
      where = ` (near line ${line}: ${sql.split("\n")[line - 1]?.trim()})`;
    }
    throw new Error(`${label}: ${e.message}${where}`);
  } finally {
    await client.end().catch(() => {});
  }
}

// The settings post-merge.sh passes to psql before the file (one "-c" each, in this order). The lock and statement
// caps make a merge whose schema change would block saves on a busy table fail fast and roll back instead of holding
// the lock for the whole one-transaction apply. Checked against post-merge.sh below so the two can't drift apart.
const PSQL_SETTINGS = [
  "set client_min_messages = warning",
  "set lock_timeout = '3s'",
  "set statement_timeout = '60s'",
];
const LOCK_TIMEOUT_MS = 3000;

/** Applies sql exactly like scripts/post-merge.sh: psql -1 -q -v ON_ERROR_STOP=1 -c "set ..." ... -f <file>. */
const execFileAsync = promisify(execFile);
async function applyWithPsql(db: string, sql: string, label: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "schema-check-"));
  const path = join(dir, "schema.sql");
  try {
    writeFileSync(path, sql);
    await execFileAsync(
      "psql",
      [urlFor(db), "-1", "-q", "-v", "ON_ERROR_STOP=1", ...PSQL_SETTINGS.flatMap((c) => ["-c", c]), "-f", path],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (err) {
    const e = err as Error & { stderr?: string; code?: string };
    if (e.code === "ENOENT") throw new Error(`${label}: psql is not installed (post-merge.sh needs it too)`);
    const msg = (e.stderr || e.message).trim().replaceAll(path, "schema.sql");
    throw new Error(`${label} (psql -1 -f, as post-merge.sh): ${msg}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Representative rows seeded into each older-version database before upgrading it. Known columns get realistic
// values (an upgrade that backfills may parse times or ids); every other text column gets a unique marker.
// Tables missing from an older version are skipped; non-text columns are left to their defaults.
const SEED_BATCH = "SEEDBATCH-0001";
const KNOWN_ROWS: Record<string, Record<string, string>[]> = {
  items: [1, 2, 3].map((k) => ({
    item_id: `SEED-ITEM-${k}`,
    item_type: k === 3 ? "rig" : "sd_card",
    home_hub: "Seed Hub",
    current_hub: "Seed Hub",
    status: "with_fo",
    current_holder: "Seed FO",
    last_event_id: `SEED-EV-${k}`,
    updated_at: `2026-01-0${k}T10:00:00.000+05:30`,
    attributes: k === 3 ? '{"colour":"red"}' : "",
  })),
  // One handover batch: three items checked out to an FO.
  events: [1, 2, 3].map((k) => ({
    event_id: `SEED-EV-${k}`,
    batch_id: SEED_BATCH,
    item_id: `SEED-ITEM-${k}`,
    action: "check_out",
    from_person: "Seed Hub Lead",
    to_person: "Seed FO",
    hub: "Seed Hub",
    status_after: "with_fo",
    occurred_at: `2026-01-0${k}T10:00:00.000+05:30`,
    recorded_at: `2026-01-0${k}T10:05:00.000+05:30`,
    recorded_by: "seed@example.com",
    note: `seed handover note ${k}`,
    from_id: "SEED-LEAD",
    to_id: "SEED-FO",
    from_hub: "Seed Hub",
  })),
  receipt_edits: [
    { edit_id: "SEED-EDIT-1", batch_id: SEED_BATCH, field: "note", old_value: "a", new_value: "b", edited_at: "2026-01-02T09:00:00.000+05:30" },
  ],
  acknowledgments: [
    { ack_id: "SEED-ACK-1", batch_id: SEED_BATCH, action: "check_out", to_id: "SEED-FO", to_person: "Seed FO", item_count: "3", created_at: "2026-01-01T10:06:00.000+05:30" },
  ],
};

// Summary / bookkeeping tables the app maintains from events (and may rebuild or refill after an upgrade); not seeded.
// Every other table gets a known row, so a new user-data table is covered without listing it anywhere.
const SUMMARY_TABLES = new Set([
  "event_totals",
  "event_totals_hubs",
  "event_totals_all",
  "event_totals_hubs_all",
  "event_totals_days_from",
  "event_totals_days_to",
  "event_totals_state",
  "receipt_heads",
  "receipt_search",
  "receipt_groups",
  "receipt_heads_state",
  "fo_checkouts",
  "fo_use_days",
  "fo_use_spans",
  "fo_checkouts_state",
  "item_latest",
  "item_person_latest",
  "rig_board",
  "rig_board_state",
  "item_summary_state",
]);

/** A generic marker value for a column of a generic seeded row (undefined = leave it to its default). */
function markerFor(table: string, col: string, type: string, i: number): unknown {
  if (type === "text" || type === "character varying") return `seed:${table}.${col}#${i + 1}`;
  if (type === "integer" || type === "bigint" || type === "smallint" || type === "numeric") return 4242 + i;
  if (type === "boolean") return true;
  if (type === "bytea") return Buffer.from(`seed:${table}.${col}#${i + 1}`);
  return undefined;
}

type Seeded = { table: string; pk: string[]; rows: Map<string, Record<string, unknown>> };

async function withClient<T>(db: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: urlFor(db) });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const q = (id: string) => `"${id.replaceAll('"', '""')}"`;
const keyOf = (pk: string[], row: Record<string, unknown>) => JSON.stringify(pk.map((c) => row[c]));

/** Reads the seeded rows (every column, as JSON) by primary key. */
async function readSeeded(c: pg.Client, table: string, pk: string[], keys: string[]): Promise<Map<string, Record<string, unknown>>> {
  const r = await c.query(
    `select to_jsonb(t) as row from ${q(table)} t where jsonb_build_array(${pk.map((k) => `t.${q(k)}`).join(", ")}) = any($1::jsonb[])`,
    [keys],
  );
  const out = new Map<string, Record<string, unknown>>();
  for (const { row } of r.rows as { row: Record<string, unknown> }[]) out.set(keyOf(pk, row), row);
  return out;
}

/**
 * Inserts KNOWN_ROWS, and one generic marker row into every other non-summary table, into the tables an
 * older-version database has, and returns them as stored.
 */
async function seed(db: string, label: string): Promise<Seeded[]> {
  return withClient(db, async (c) => {
    const out: Seeded[] = [];
    await c.query("begin");
    try {
      const present = (
        await c.query(
          `select table_name as t from information_schema.tables
            where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
        )
      ).rows.map((r) => r.t as string);
      const plan: [string, Record<string, string>[]][] = [
        ...Object.entries(KNOWN_ROWS),
        ...present.filter((t) => !(t in KNOWN_ROWS) && !SUMMARY_TABLES.has(t)).map((t): [string, Record<string, string>[]] => [t, [{}]]),
      ];
      for (const [table, rows] of plan) {
        const cols = (
          await c.query(
            `select column_name, data_type, is_identity, column_default is not null as has_default, is_nullable = 'YES' as nullable
               from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`,
            [table],
          )
        ).rows as { column_name: string; data_type: string; is_identity: string; has_default: boolean; nullable: boolean }[];
        if (!cols.length) continue; // this older version has no such table yet
        const pk = (
          await c.query(
            `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
              where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`,
            [`public.${q(table)}`],
          )
        ).rows.map((r) => r.attname as string);
        if (!pk.length) throw new Error(`table ${table} has no primary key to find the seeded rows by`);
        const keys: string[] = [];
        for (const [i, values] of rows.entries()) {
          const names: string[] = [];
          const params: unknown[] = [];
          for (const col of cols) {
            if (col.is_identity === "YES") continue;
            let v: unknown;
            if (col.column_name in values) v = values[col.column_name];
            else v = markerFor(table, col.column_name, col.data_type, i);
            if (v === undefined) {
              if (col.has_default || col.nullable) continue;
              throw new Error(`no seed value for column ${table}.${col.column_name} (${col.data_type}); add one in markerFor()`);
            }
            names.push(q(col.column_name));
            params.push(v);
          }
          const r = await c
            .query(
              `insert into ${q(table)} (${names.join(", ")}) values (${params.map((_, j) => `$${j + 1}`).join(", ")}) returning to_jsonb(${q(table)}) as row`,
              params,
            )
            .catch((err) => {
              throw new Error(`seeding a known ${table} row failed: ${(err as Error).message}`);
            });
          keys.push(keyOf(pk, r.rows[0].row));
        }
        out.push({ table, pk, rows: await readSeeded(c, table, pk, keys) });
      }
      await c.query("commit");
    } catch (err) {
      await c.query("rollback").catch(() => {});
      throw new Error(`${label}: ${(err as Error).message}`);
    }
    return out;
  });
}

/** After an upgrade: every seeded row is still there, every column it had keeps its value, and select * works. */
async function verifySeeded(db: string, seeded: Seeded[], label: string): Promise<string[]> {
  return withClient(db, async (c) => {
    const problems: string[] = [];
    for (const { table, pk, rows } of seeded) {
      const exists = (await c.query(`select to_regclass($1) is not null as ok`, [`public.${q(table)}`])).rows[0].ok;
      if (!exists) {
        problems.push(`${label}: table ${table} (with ${rows.size} existing row(s)) is gone`);
        continue;
      }
      // Readable through the current schema: select every current column of the rows, as the app does.
      await c.query(`select * from ${q(table)} limit 5`).catch((err) => {
        problems.push(`${label}: reading ${table} failed: ${(err as Error).message}`);
      });
      let after: Map<string, Record<string, unknown>>;
      try {
        after = await readSeeded(c, table, pk, [...rows.keys()]);
      } catch (err) {
        problems.push(`${label}: reading the seeded ${table} rows failed: ${(err as Error).message}`);
        continue;
      }
      for (const [key, before] of rows) {
        const now = after.get(key);
        if (!now) {
          problems.push(`${label}: ${table} row ${key} was lost`);
          continue;
        }
        for (const [col, v] of Object.entries(before)) {
          if (!(col in now)) problems.push(`${label}: column ${table}.${col} was dropped (row ${key} had ${JSON.stringify(v)})`);
          else if (JSON.stringify(now[col]) !== JSON.stringify(v))
            problems.push(`${label}: ${table}.${col} of row ${key} changed from ${JSON.stringify(v)} to ${JSON.stringify(now[col])}`);
        }
      }
    }
    return problems;
  });
}

// ---- App-kept summaries of the seeded handover ----
// The app keeps summary tables of the events (receipts, movement totals and their copies, FO check-outs and field
// usage, per-item latest events, the rig board), trusted only while their state row says so (built_gen = gen, plus
// the flags below). An upgrade must either leave the seeded handover's summary rows exactly as the app would
// write them, or mark them for rebuild; an upgrade that resets, reshapes or backfills them wrongly while they stay
// "trusted" would show wrong receipts or counts for existing data, and fails here.
// Expected rows come from the app's own rebuild code (src/lib/store), run on a reference scratch database with the
// current schema and the same known rows (event _seq numbers matched to the older database's, since summaries
// copy them). Before the upgrade they are written into whichever of those tables the older version has (its
// columns only) and its state rows are marked built; afterwards each table (or column) whose state still says
// "trusted" must hold exactly the expected rows for the seeded handover.
type StateTrust = string; // SQL over the state tables (aliases et, rh, fo, its), true when the app reads the rows
const SUMMARIES: { table: string; trust: StateTrust; columns?: Record<string, StateTrust> }[] = [
  ...["event_totals", "event_totals_hubs"].map((table) => ({ table, trust: "et.gen = et.built_gen" })),
  ...["event_totals_all", "event_totals_hubs_all", "event_totals_days_from", "event_totals_days_to"].map((table) => ({
    table,
    trust: "et.gen = et.built_gen and et.copies_built",
  })),
  ...["receipt_heads", "receipt_search", "receipt_groups"].map((table) => ({ table, trust: "rh.gen = rh.built_gen" })),
  { table: "fo_checkouts", trust: "fo.gen = fo.built_gen" },
  {
    // Before days_v2 the day rows are read through the older reader (open check-outs from fo_checkouts), so only
    // the original columns count; prev_d only while the spans are built for this gen.
    table: "fo_use_days",
    trust: "fo.gen = fo.built_gen",
    columns: {
      item_type: "fo.gen = fo.built_gen and fo.days_v2",
      open_n: "fo.gen = fo.built_gen and fo.days_v2",
      open_s: "fo.gen = fo.built_gen and fo.days_v2",
      prev_d: "fo.gen = fo.built_gen and fo.days_v2 and fo.spans_gen = fo.gen",
    },
  },
  { table: "fo_use_spans", trust: "fo.gen = fo.built_gen and fo.days_v2 and fo.spans_gen = fo.gen" },
  ...["item_latest", "item_person_latest", "rig_board", "rig_board_state"].map((table) => ({ table, trust: "its.gen = its.built_gen" })),
];
const STATE_FROM = `(select 1) one
  left join event_totals_state et on et.id = 1 left join receipt_heads_state rh on rh.id = 1
  left join fo_checkouts_state fo on fo.id = 1 left join item_summary_state its on its.id = 1`;
// Before the upgrade: every state column the older version has that says "built" (gen-valued ones set to gen).
const BUILT_FLAGS: Record<string, Record<string, "gen" | "true" | "0" | "null">> = {
  event_totals_state: { built_gen: "gen", copies_built: "true" },
  receipt_heads_state: { built_gen: "gen" },
  fo_checkouts_state: { built_gen: "gen", days_v2: "true", spans_gen: "gen", next_gen: "0", next_from: "null" },
  item_summary_state: { built_gen: "gen" },
};
// Every summary row of the seeded handover has one of these in some column (and no sampled real row does).
const SEED_MARKS = ["%SEED-ITEM-%", "%SEEDBATCH-%", "%Seed Hub%", "%SEED-FO%", "%SEED-LEAD%"];
type Summaries = Map<string, Record<string, unknown>[]>;

async function seededSummaryRows(c: pg.Client | pg.PoolClient, table: string): Promise<Record<string, unknown>[]> {
  const r = await c.query(`select to_jsonb(t) as row from ${q(table)} t where to_jsonb(t)::text like any($1::text[])`, [SEED_MARKS]);
  return (r.rows as { row: Record<string, unknown> }[]).map((x) => x.row);
}

// The store's rebuilds log their progress; keep this script's output to its own lines.
const realLog = console.log;
console.log = (...args: unknown[]) => {
  if (typeof args[0] === "string" && /^\[(event totals|fo checkouts|item summaries|receipts)\]/.test(args[0])) return;
  realLog(...args);
};

const references = new Map<string, Promise<Summaries>>();
/**
 * The summary rows the app's rebuild code writes for the known rows, with the given events' _seq numbers
 * (event_id -> _seq); one reference scratch database per distinct numbering.
 */
function expectedSummaries(seqs: Record<string, unknown>, makeDb: () => Promise<string>): Promise<Summaries> {
  const key = JSON.stringify(Object.entries(seqs).sort());
  let p = references.get(key);
  if (!p) {
    p = (async () => {
      const db = await makeDb();
      await apply(db, current, "building the reference database for the summaries");
      await seed(db, "adding known rows to the reference database");
      const [{ createPool }, { EventTotals }, { ReceiptHeads }, { FoCheckouts }, { ItemSummaries }] = await Promise.all([
        import("../src/lib/store/postgres"),
        import("../src/lib/store/event-totals"),
        import("../src/lib/store/receipt-heads"),
        import("../src/lib/store/fo-checkouts"),
        import("../src/lib/store/item-summaries"),
      ]);
      const pool = createPool(urlFor(db));
      try {
        for (const [eventId, seq] of Object.entries(seqs)) {
          await pool.query(`update events set _seq = $2 where event_id = $1`, [eventId, seq]);
        }
        await new EventTotals(pool).rebuild({ force: true });
        await new ReceiptHeads(pool).rebuild({ force: true });
        await new FoCheckouts(pool).rebuild({ force: true });
        await new ItemSummaries(pool).rebuild({ force: true });
        const out: Summaries = new Map();
        const c = await pool.connect();
        try {
          const st = await c.query(
            `select ${SUMMARIES.map((s, i) => `(${s.trust}) as t${i}`).join(", ")} from ${STATE_FROM}`,
          );
          for (const [i, s] of SUMMARIES.entries()) {
            if (st.rows[0][`t${i}`] !== true) throw new Error(`the app's rebuild left ${s.table} not marked built`);
            out.set(s.table, await seededSummaryRows(c, s.table));
          }
        } finally {
          c.release();
        }
        for (const t of ["event_totals", "receipt_heads", "fo_checkouts", "item_latest"]) {
          if (!out.get(t)?.length) throw new Error(`the app's rebuild wrote no ${t} rows for the seeded handover`);
        }
        return out;
      } finally {
        await pool.end().catch(() => {});
      }
    })().catch((err) => {
      throw new Error(`building the expected summaries with the app's rebuild code: ${(err as Error).message}`);
    });
    references.set(key, p);
  }
  return p;
}

/**
 * Writes the expected summary rows into the tables an older-version database has (its columns only) and marks
 * its state rows built, as if the app had kept them while saving the seeded handover.
 */
async function seedSummaries(db: string, seeded: Seeded[], makeDb: () => Promise<string>, label: string): Promise<Summaries> {
  const events = seeded.find((s) => s.table === "events");
  if (!events) throw new Error(`${label}: no seeded events`);
  const seqs: Record<string, unknown> = {};
  for (const row of events.rows.values()) seqs[String(row.event_id)] = row._seq;
  const expected = await expectedSummaries(seqs, makeDb);
  await withClient(db, async (c) => {
    await c.query("begin");
    try {
      for (const [table, rows] of expected) {
        const cols = (
          await c.query(`select column_name from information_schema.columns where table_schema = current_schema() and table_name = $1`, [table])
        ).rows.map((r) => r.column_name as string);
        if (!cols.length || !rows.length) continue; // that version has no such table yet
        const list = cols.filter((col) => col in rows[0]).map(q).join(", ");
        await c.query(`insert into ${q(table)} (${list}) select ${list} from jsonb_populate_recordset(null::${q(table)}, $1::jsonb)`, [
          JSON.stringify(rows),
        ]);
      }
      for (const [table, flags] of Object.entries(BUILT_FLAGS)) {
        const cols = new Set(
          (
            await c.query(`select column_name from information_schema.columns where table_schema = current_schema() and table_name = $1`, [table])
          ).rows.map((r) => r.column_name as string),
        );
        if (!cols.has("gen")) continue;
        await c.query(`insert into ${q(table)} (id) values (1) on conflict (id) do nothing`);
        const sets = Object.entries(flags)
          .filter(([col]) => cols.has(col))
          .map(([col, v]) => `${q(col)} = ${v}`);
        if (sets.length) await c.query(`update ${q(table)} set ${sets.join(", ")} where id = 1`);
      }
      await c.query("commit");
    } catch (err) {
      await c.query("rollback").catch(() => {});
      throw new Error(`${label}: ${(err as Error).message}`);
    }
  });
  return expected;
}

/**
 * After an upgrade: every summary table (or column) the state still marks trusted holds exactly the expected rows
 * for the seeded handover. Returns the problems and how many tables were compared / left marked for rebuild.
 */
async function verifySummaries(db: string, expected: Summaries, label: string): Promise<{ problems: string[]; checked: number; marked: number }> {
  return withClient(db, async (c) => {
    const problems: string[] = [];
    let checked = 0;
    let marked = 0;
    const trusts = [...new Set(SUMMARIES.flatMap((s) => [s.trust, ...Object.values(s.columns ?? {})]))];
    let state: Record<string, boolean>;
    try {
      const r = await c.query(`select ${trusts.map((t, i) => `coalesce(${t}, false) as t${i}`).join(", ")} from ${STATE_FROM}`);
      state = Object.fromEntries(trusts.map((t, i) => [t, r.rows[0][`t${i}`] === true]));
    } catch (err) {
      return { problems: [`${label}: reading the summaries' state rows failed: ${(err as Error).message}`], checked, marked };
    }
    for (const s of SUMMARIES) {
      if (!state[s.trust]) {
        marked++;
        continue;
      }
      checked++;
      let now: Record<string, unknown>[];
      try {
        now = await seededSummaryRows(c, s.table);
      } catch (err) {
        problems.push(`${label}: ${s.table} is marked built but reading it failed: ${(err as Error).message}`);
        continue;
      }
      const pk = (
        await c.query(
          `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
            where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`,
          [`public.${q(s.table)}`],
        )
      ).rows.map((r) => r.attname as string);
      const want = new Map((expected.get(s.table) ?? []).map((r) => [keyOf(pk, r), r]));
      const got = new Map(now.map((r) => [keyOf(pk, r), r]));
      const where = `${s.table} (marked built, so the app reads it)`;
      for (const [key, w] of want) {
        const g = got.get(key);
        if (!g) {
          problems.push(`${label}: ${where} lost the seeded handover's row ${key}`);
          continue;
        }
        for (const [col, v] of Object.entries(w)) {
          const colTrust = s.columns?.[col];
          if (colTrust && !state[colTrust]) continue; // that column is marked for rebuild
          if (JSON.stringify(g[col]) !== JSON.stringify(v))
            problems.push(`${label}: ${where} row ${key}: ${col} is ${JSON.stringify(g[col])}, the events give ${JSON.stringify(v)}`);
        }
      }
      for (const key of got.keys()) {
        if (!want.has(key)) problems.push(`${label}: ${where} has a row ${key} the seeded events do not give`);
      }
    }
    return { problems, checked, marked };
  });
}

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
const tag = `${Date.now().toString(36)}_${process.pid}`;
const emptyDb = `schema_check_empty_${tag}`;
const psqlEmptyDb = `schema_check_psql_empty_${tag}`;
const scratch: string[] = [];
const failures: string[] = [];
async function createScratch(db: string): Promise<string> {
  scratch.push(db); // registered before creating, so the finally block always drops it
  await admin.query(`create database "${db}"`);
  return db;
}
try {
  await createScratch(emptyDb);
  await createScratch(psqlEmptyDb);

  for (const run of [1, 2]) {
    try {
      await apply(emptyDb, current, `empty database, apply #${run}`);
    } catch (err) {
      failures.push((err as Error).message);
      break;
    }
  }

  // One sample of the source's rows, copied into every upgrade database below.
  const sample = await sampleSource(admin);
  const seededTables = sample.size;
  const seededRows = [...sample.values()].reduce((n, s) => n + s.rows, 0);

  let prevs: Base[] = [];
  try {
    prevs = await previousSchemas();
  } catch (err) {
    failures.push(`could not find earlier versions of schema.sql to upgrade from: ${(err as Error).message}`);
  }
  // Each upgrade check gets its own pair of scratch databases; they run in parallel to keep the test command quick.
  // The databases are created one by one first (one admin connection), then the checks run concurrently.
  const upgradeDbs: { pgDb: string; psqlDb: string }[] = [];
  for (let i = 0; i < prevs.length; i++) {
    upgradeDbs.push({
      pgDb: await createScratch(`schema_check_upgrade_${i}_${tag}`),
      psqlDb: await createScratch(`schema_check_psql_upgrade_${i}_${tag}`),
    });
  }
  let knownTables = 0; // most tables given known rows in any one older version
  // Reference databases for the expected summaries (created on demand; also dropped at the end).
  let refs = 0;
  const makeRefDb = () => createScratch(`schema_check_reference_${refs++}_${tag}`);
  const summaryStats: string[] = [];
  const upgradeChecks = prevs.map(async (prev, i) => {
    const { pgDb, psqlDb } = upgradeDbs[i];
    let pgSeeded: Seeded[] = [];
    let pgSummaries: Summaries = new Map();
    try {
      await apply(pgDb, prev.sql, `building schema version ${prev.ref}`);
      await seedInto(pgDb, sample, `schema version ${prev.ref}`);
      pgSeeded = await seed(pgDb, `adding known rows to schema version ${prev.ref}`);
      knownTables = Math.max(knownTables, pgSeeded.length);
      pgSummaries = await seedSummaries(pgDb, pgSeeded, makeRefDb, `adding the seeded handover's summaries to schema version ${prev.ref}`);
    } catch (err) {
      failures.push((err as Error).message);
      return;
    }
    try {
      await apply(pgDb, current, `upgrading a database built from schema version ${prev.ref} with existing rows`);
    } catch (err) {
      let named: string | null = null;
      try {
        named = await findFailingStatement(pgDb, current);
      } catch (e) {
        named = `(could not replay statement by statement: ${(e as Error).message})`;
      }
      failures.push(`${(err as Error).message}${named ? `\n    ${named}` : ""}`);
    }
    try {
      failures.push(...(await verifySeeded(pgDb, pgSeeded, `known rows after upgrading from ${prev.ref}`)));
    } catch (err) {
      failures.push(`checking known rows after upgrading from ${prev.ref}: ${(err as Error).message}`);
    }
    try {
      const v = await verifySummaries(pgDb, pgSummaries, `summaries of the seeded handover after upgrading from ${prev.ref}`);
      failures.push(...v.problems);
      summaryStats.push(`${prev.ref}: ${v.checked} kept, ${v.marked} marked for rebuild`);
    } catch (err) {
      failures.push(`checking the seeded handover's summaries after upgrading from ${prev.ref}: ${(err as Error).message}`);
    }
    // The same upgrade, applied the way post-merge.sh does it (psql -1 -f), then once more
    // (the next merge must also succeed on the upgraded database).
    try {
      await applyWithPsql(psqlDb, prev.sql, `building schema version ${prev.ref}`);
      await seedInto(psqlDb, sample, `schema version ${prev.ref} (psql)`);
      const seeded = await seed(psqlDb, `adding known rows to schema version ${prev.ref} (psql)`);
      const summaries = await seedSummaries(psqlDb, seeded, makeRefDb, `adding the seeded handover's summaries to schema version ${prev.ref} (psql)`);
      await applyWithPsql(psqlDb, current, `upgrading a database built from schema version ${prev.ref}`);
      await applyWithPsql(psqlDb, current, `re-applying to the database upgraded from ${prev.ref}`);
      failures.push(
        ...(await verifySeeded(psqlDb, seeded, `known rows after upgrading from ${prev.ref} with psql -1 -f and re-applying`)),
      );
      failures.push(
        ...(
          await verifySummaries(psqlDb, summaries, `summaries of the seeded handover after upgrading from ${prev.ref} with psql -1 -f and re-applying`)
        ).problems,
      );
    } catch (err) {
      failures.push((err as Error).message);
    }
  });

  // The empty-database check, applied the way post-merge.sh does it (psql -1 -f).
  for (const run of [1, 2]) {
    try {
      await applyWithPsql(psqlEmptyDb, current, `empty database, apply #${run}`);
    } catch (err) {
      failures.push((err as Error).message);
      break;
    }
  }
  const settled = await Promise.allSettled(upgradeChecks);
  for (const r of settled) {
    if (r.status === "rejected") failures.push(`setting up an upgrade check: ${(r.reason as Error).message}`);
  }

  // post-merge.sh must pass the same settings (each as its own -c "<setting>", in this order).
  try {
    const postMerge = readFileSync(fileURLToPath(new URL("../../../scripts/post-merge.sh", import.meta.url)), "utf8");
    let at = postMerge.search(/^psql /m);
    if (at < 0) throw new Error("no psql call found");
    for (const c of PSQL_SETTINGS) {
      const next = postMerge.indexOf(`-c "${c}"`, at);
      if (next < 0) throw new Error(`its psql call is missing -c "${c}" (or has it out of order)`);
      at = next;
    }
  } catch (err) {
    failures.push(`scripts/post-merge.sh no longer applies schema.sql with check-schema's psql settings: ${(err as Error).message}`);
  }

  // A merge must not wait on a busy table: while another session holds a lock like a save's (row exclusive on
  // "events"), re-applying the file must give up after lock_timeout and roll back, not queue saves behind it.
  if (!failures.length) {
    const holder = new pg.Client({ connectionString: urlFor(psqlEmptyDb) });
    await holder.connect();
    try {
      await holder.query(`begin; lock table "events" in row exclusive mode`);
      const started = Date.now();
      let error: string | null = null;
      try {
        await applyWithPsql(psqlEmptyDb, current, "re-applying while a save holds events");
      } catch (err) {
        error = (err as Error).message;
      }
      const took = Date.now() - started;
      if (!error) {
        // The file's "create index if not exists ... on events" lines need a lock that conflicts with a save's, so
        // the apply should have waited and timed out; finishing means no statement touched events any more.
        failures.push(
          "re-applying while a save holds events did not hit lock_timeout; if schema.sql no longer locks events," +
            " point this check at a table it does lock",
        );
      } else if (!/lock timeout/i.test(error)) {
        failures.push(`re-applying while a save holds events failed for another reason: ${error}`);
      } else if (took > LOCK_TIMEOUT_MS + 10_000) {
        failures.push(`re-applying while a save holds events only gave up after ${took} ms (lock_timeout not applied?)`);
      }
    } finally {
      await holder.query("rollback").catch(() => {});
      await holder.end().catch(() => {});
    }
  }

  if (failures.length) {
    console.error("check-schema: db/schema.sql would break existing databases:");
    for (const f of failures) console.error(`  - ${f}`);
    console.error(
      "Every statement must be safe to re-run inside one transaction (tests and post-merge.sh's psql -1 -f both use one):\n" +
        "use \"if not exists\" / \"or replace\" / \"drop ... if exists\", guard data changes, never use\n" +
        "\"create index concurrently\", and never \"commit\" part-way through the file.\n" +
        "A new constraint or unique index must first fix (or skip) existing rows that break it.\n" +
        "Existing rows must survive an upgrade unchanged: never drop a column or table that holds data, and never\n" +
        "rewrite or delete existing rows (backfill only newly added columns). A new summary table the app rebuilds from\n" +
        "events (so an upgrade may refill it) belongs in SUMMARY_TABLES in scripts/check-schema.mts.\n" +
        "A change to an app-kept summary table (receipts, movement totals, field usage, per-item summaries) must keep\n" +
        "its rows right or mark them for rebuild (bump gen in its state row, as the item_person_latest change does).",
    );
    process.exitCode = 1;
  } else {
    console.log(
      `check-schema: db/schema.sql applies twice to an empty database and upgrades ${prevs.length} earlier version(s)` +
        ` holding ${seededRows} copied rows from ${seededTables} tables` +
        ` (${prevs.map((p) => p.ref).join(", ")}) keeping their known rows in ${knownTables} tables intact, both as one query and with` +
        " psql -1 -f (as post-merge.sh does, with its lock/statement timeouts); a merge gives up instead of waiting" +
        " on a busy events table;" +
        ` the seeded handover's summary tables stay right or are marked for rebuild (${summaryStats.join("; ")})`,
    );
  }
} finally {
  for (const db of scratch) {
    await admin.query(`drop database if exists "${db}" with (force)`).catch((err) => {
      console.error(`check-schema: could not drop scratch database ${db}: ${(err as Error).message}`);
      process.exitCode = 1;
    });
  }
  await admin.end().catch(() => {});
}
