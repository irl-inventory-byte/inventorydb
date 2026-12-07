// Checks that db/schema.sql can be re-applied safely, the way every merge (scripts/post-merge.sh) and
// `npm run db:schema` (scripts/apply-schema.mts) re-apply it to databases that already have the tables:
//   1. on an empty scratch database, applied twice (the second run must change nothing and not fail);
//   2. on a scratch database built from the previous committed schema.sql, applied once (an upgrade).
// Those applies are one multi-statement query, i.e. one transaction (like apply-schema.mts), so "create index
// concurrently" or a non-idempotent statement ("create table" without "if not exists", an "add column" that
// already exists) fails here.
// Both are then repeated exactly the way scripts/post-merge.sh applies the file: psql -1 -v ON_ERROR_STOP=1 -f, i.e.
// through psql's own statement splitting and meta-command handling, as one transaction (a failure part-way through
// rolls back the whole file instead of leaving a half-upgraded database). The psql upgrade database is then applied
// once more (the next merge must also succeed on the upgraded database).
// The scratch databases live next to DATABASE_URL's database and are dropped afterwards (skipped without one).
// Compare against a specific version with SCHEMA_BASE_REF=<git ref> (default: the newest commit whose schema.sql
// differs from the current file).
import { execFileSync } from "node:child_process";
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

/** The previous committed schema.sql: the newest version in history that differs from the current file. */
function previousSchema(): { ref: string; sql: string } {
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  const path = relative(top, file);
  const explicit = process.env.SCHEMA_BASE_REF;
  if (explicit) return { ref: explicit, sql: git(["show", `${explicit}:${path}`], top) };
  const commits = git(["rev-list", "--max-count=50", "HEAD", "--", path], top).split("\n").filter(Boolean);
  for (const c of commits) {
    let sql: string;
    try {
      sql = git(["show", `${c}:${path}`], top);
    } catch {
      continue; // file deleted/absent in that commit
    }
    if (sql !== current) return { ref: c.slice(0, 12), sql };
  }
  throw new Error(`no earlier committed version of ${path} differs from the current file`);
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
function applyWithPsql(db: string, sql: string, label: string): void {
  const dir = mkdtempSync(join(tmpdir(), "schema-check-"));
  const path = join(dir, "schema.sql");
  try {
    writeFileSync(path, sql);
    execFileSync(
      "psql",
      [urlFor(db), "-1", "-q", "-v", "ON_ERROR_STOP=1", "-c", "set client_min_messages = warning", "-f", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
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
const upgradeDb = `schema_check_upgrade_${tag}`;
const psqlEmptyDb = `schema_check_psql_empty_${tag}`;
const psqlUpgradeDb = `schema_check_psql_upgrade_${tag}`;
const scratch = [emptyDb, upgradeDb, psqlEmptyDb, psqlUpgradeDb];
const failures: string[] = [];
try {
  for (const db of scratch) await admin.query(`create database "${db}"`);

  for (const run of [1, 2]) {
    try {
      await apply(emptyDb, current, `empty database, apply #${run}`);
    } catch (err) {
      failures.push((err as Error).message);
      break;
    }
  }

  let prev: { ref: string; sql: string } | null = null;
  try {
    prev = previousSchema();
  } catch (err) {
    failures.push(`could not read the previous committed schema.sql from git: ${(err as Error).message}`);
  }
  if (prev) {
    try {
      await apply(upgradeDb, prev.sql, `building the previous schema (${prev.ref})`);
      await apply(upgradeDb, current, `upgrading a database built from the previous schema (${prev.ref})`);
    } catch (err) {
      failures.push((err as Error).message);
    }
  }

  // The same two checks, applied the way post-merge.sh does it (statement by statement, autocommit).
  for (const run of [1, 2]) {
    try {
      applyWithPsql(psqlEmptyDb, current, `empty database, apply #${run}`);
    } catch (err) {
      failures.push((err as Error).message);
      break;
    }
  }
  if (prev) {
    try {
      applyWithPsql(psqlUpgradeDb, prev.sql, `building the previous schema (${prev.ref})`);
      applyWithPsql(psqlUpgradeDb, current, `upgrading a database built from the previous schema (${prev.ref})`);
      applyWithPsql(psqlUpgradeDb, current, `re-applying to the upgraded database (${prev.ref})`);
    } catch (err) {
      failures.push((err as Error).message);
    }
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
      `check-schema: db/schema.sql applies twice to an empty database and upgrades the previous schema (${prev!.ref}),` +
        " both as one query and with psql -1 -f (as post-merge.sh does)",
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
