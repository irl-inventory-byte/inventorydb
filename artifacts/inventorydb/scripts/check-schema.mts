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
// Versions: the newest SCHEMA_BASE_DEPTH (default 4) distinct earlier versions of schema.sql in git history, plus
// SCHEMA_BASE_REF=<git ref> when given (e.g. the commit the published app was built from), checked first.
// Each older-version database also gets known rows (after the copied sample) before the upgrade: realistic items, a
// handover batch of events, a receipt edit and an acknowledgment for that batch, plus one row of generic marker values
// in every other table that version has (people, users, qc_checks, travel_bookings, settings, ...), except the
// app-maintained summary tables in SUMMARY_TABLES (rebuilt from events by the app, so an upgrade may refill them).
// Afterwards every seeded row must still be there with every column it had unchanged, and readable through the
// current schema (select * of the current columns). So an upgrade that drops, rewrites or truncates existing data in
// any user-data table fails here, not only one that errors.
import { execFile, execFileSync } from "node:child_process";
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

/**
 * Earlier committed versions of schema.sql to upgrade from: SCHEMA_BASE_REF (if set) first, then the newest
 * SCHEMA_BASE_DEPTH distinct versions in history that differ from the current file (newest first).
 */
function previousSchemas(): { ref: string; sql: string }[] {
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  const path = relative(top, file);
  const depthEnv = process.env.SCHEMA_BASE_DEPTH;
  const depth = depthEnv === undefined || depthEnv === "" ? 4 : Number(depthEnv);
  if (!Number.isInteger(depth) || depth < 0) throw new Error(`SCHEMA_BASE_DEPTH must be a whole number >= 0, got "${depthEnv}"`);
  const out: { ref: string; sql: string }[] = [];
  const seen = new Set<string>([current]);
  const explicit = process.env.SCHEMA_BASE_REF;
  if (explicit) {
    const sql = git(["show", `${explicit}:${path}`], top);
    if (sql !== current) {
      out.push({ ref: explicit, sql });
      seen.add(sql);
    } else {
      console.log(`check-schema: SCHEMA_BASE_REF ${explicit} has the same schema.sql as now; nothing to upgrade from it`);
    }
  }
  if (depth === 0) return out;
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
  if (!out.length) throw new Error(`no earlier committed version of ${path} differs from the current file`);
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

  let prevs: { ref: string; sql: string }[] = [];
  try {
    prevs = previousSchemas();
  } catch (err) {
    failures.push(`could not read earlier committed versions of schema.sql from git: ${(err as Error).message}`);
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
  const upgradeChecks = prevs.map(async (prev, i) => {
    const { pgDb, psqlDb } = upgradeDbs[i];
    let pgSeeded: Seeded[] = [];
    try {
      await apply(pgDb, prev.sql, `building schema version ${prev.ref}`);
      await seedInto(pgDb, sample, `schema version ${prev.ref}`);
      pgSeeded = await seed(pgDb, `adding known rows to schema version ${prev.ref}`);
      knownTables = Math.max(knownTables, pgSeeded.length);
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
    // The same upgrade, applied the way post-merge.sh does it (psql -1 -f), then once more
    // (the next merge must also succeed on the upgraded database).
    try {
      await applyWithPsql(psqlDb, prev.sql, `building schema version ${prev.ref}`);
      await seedInto(psqlDb, sample, `schema version ${prev.ref} (psql)`);
      const seeded = await seed(psqlDb, `adding known rows to schema version ${prev.ref} (psql)`);
      await applyWithPsql(psqlDb, current, `upgrading a database built from schema version ${prev.ref}`);
      await applyWithPsql(psqlDb, current, `re-applying to the database upgraded from ${prev.ref}`);
      failures.push(
        ...(await verifySeeded(psqlDb, seeded, `known rows after upgrading from ${prev.ref} with psql -1 -f and re-applying`)),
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
        "events (so an upgrade may refill it) belongs in SUMMARY_TABLES in scripts/check-schema.mts.",
    );
    process.exitCode = 1;
  } else {
    console.log(
      `check-schema: db/schema.sql applies twice to an empty database and upgrades ${prevs.length} earlier version(s)` +
        ` holding ${seededRows} copied rows from ${seededTables} tables` +
        ` (${prevs.map((p) => p.ref).join(", ")}) keeping their known rows in ${knownTables} tables intact, both as one query and with` +
        " psql -1 -f (as post-merge.sh does, with its lock/statement timeouts); a merge gives up instead of waiting" +
        " on a busy events table",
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
