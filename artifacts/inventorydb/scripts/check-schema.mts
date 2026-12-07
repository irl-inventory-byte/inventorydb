// Checks that db/schema.sql can be re-applied safely, the way every merge (scripts/post-merge.sh) and
// `npm run db:schema` (scripts/apply-schema.mts) re-apply it to databases that already have the tables:
//   1. on an empty scratch database, applied twice (the second run must change nothing and not fail);
//   2. on scratch databases built from each of the last few distinct committed versions of schema.sql, applied
//      once (an upgrade). The published database and older task forks can be several versions behind, and a
//      change may depend on an intermediate version's columns or indexes, so one version back is not enough.
// Those applies are one multi-statement query, i.e. one transaction (like apply-schema.mts), so "create index
// concurrently" or a non-idempotent statement ("create table" without "if not exists", an "add column" that
// already exists) fails here.
// Both are then repeated exactly the way scripts/post-merge.sh applies the file: psql -1 -v ON_ERROR_STOP=1 -f, i.e.
// through psql's own statement splitting and meta-command handling, as one transaction (a failure part-way through
// rolls back the whole file instead of leaving a half-upgraded database). The psql upgrade database is then applied
// once more (the next merge must also succeed on the upgraded database).
// The scratch databases live next to DATABASE_URL's database and are dropped afterwards (skipped without one).
// Versions: the newest SCHEMA_BASE_DEPTH (default 4) distinct earlier versions of schema.sql in git history, plus
// SCHEMA_BASE_REF=<git ref> when given (e.g. the commit the published app was built from), checked first.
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

/** Applies sql exactly like scripts/post-merge.sh: psql -1 -q -v ON_ERROR_STOP=1 -c "set ..." -f <file>. */
const execFileAsync = promisify(execFile);
async function applyWithPsql(db: string, sql: string, label: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "schema-check-"));
  const path = join(dir, "schema.sql");
  try {
    writeFileSync(path, sql);
    await execFileAsync(
      "psql",
      [urlFor(db), "-1", "-q", "-v", "ON_ERROR_STOP=1", "-c", "set client_min_messages = warning", "-f", path],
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
  const upgradeChecks = prevs.map(async (prev, i) => {
    const { pgDb, psqlDb } = upgradeDbs[i];
    try {
      await apply(pgDb, prev.sql, `building schema version ${prev.ref}`);
      await apply(pgDb, current, `upgrading a database built from schema version ${prev.ref}`);
    } catch (err) {
      failures.push((err as Error).message);
    }
    // The same upgrade, applied the way post-merge.sh does it (psql -1 -f), then once more
    // (the next merge must also succeed on the upgraded database).
    try {
      await applyWithPsql(psqlDb, prev.sql, `building schema version ${prev.ref}`);
      await applyWithPsql(psqlDb, current, `upgrading a database built from schema version ${prev.ref}`);
      await applyWithPsql(psqlDb, current, `re-applying to the database upgraded from ${prev.ref}`);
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

  if (failures.length) {
    console.error("check-schema: db/schema.sql would break existing databases:");
    for (const f of failures) console.error(`  - ${f}`);
    console.error(
      "Every statement must be safe to re-run inside one transaction (tests and post-merge.sh's psql -1 -f both use one):\n" +
        "use \"if not exists\" / \"or replace\" / \"drop ... if exists\", guard data changes, never use\n" +
        "\"create index concurrently\", and never \"commit\" part-way through the file.",
    );
    process.exitCode = 1;
  } else {
    console.log(
      `check-schema: db/schema.sql applies twice to an empty database and upgrades ${prevs.length} earlier version(s)` +
        ` (${prevs.map((p) => p.ref).join(", ")}), both as one query and with psql -1 -f (as post-merge.sh does)`,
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
