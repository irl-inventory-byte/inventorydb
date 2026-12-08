// Checks what a merge does when db/schema.sql fails part-way through: scripts/post-merge.sh applies the file with
// psql -1 -v ON_ERROR_STOP=1 -f (one transaction, stop at the first error), so the whole file must roll back, psql
// must exit non-zero (3) so the merge stops, and the output must name the failing line and say the schema is unchanged.
//
// The psql block is read straight out of scripts/post-merge.sh (from the `psql "$DATABASE_URL"` line to the end of its
// `|| { ... }` failure handler) and run with bash against scratch databases, with db/schema.sql replaced by a copy that
// has a new table, a new column and then a failing statement inserted mid-file. Dropping -1 or ON_ERROR_STOP, or
// pointing the command at another file, makes this test fail.
//
// Two scratch databases (next to DATABASE_URL's database, dropped afterwards; skipped without DATABASE_URL):
//   - "existing": the current schema already applied, as on a real merge; nothing may be added or changed;
//   - "empty": nothing may be created at all (not even the tables before the failing line).
// The unmodified file is also run through the same block once, so a broken harness can't pass by always failing.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (!process.env.DATABASE_URL) {
  console.log("test-post-merge-rollback: skipped (no DATABASE_URL)");
  process.exit(0);
}

const schemaRel = "artifacts/inventorydb/db/schema.sql";
const recordRel = "artifacts/inventorydb/db/record-schema.sql";
const recordFile = fileURLToPath(new URL("../db/record-schema.sql", import.meta.url));
const schemaFile = fileURLToPath(new URL("../db/schema.sql", import.meta.url));
const postMergeFile = fileURLToPath(new URL("../../../scripts/post-merge.sh", import.meta.url));
const current = readFileSync(schemaFile, "utf8");

/** The psql command of post-merge.sh, including a `|| { ... }` failure handler when there is one. */
function postMergePsqlBlock(): string {
  const lines = readFileSync(postMergeFile, "utf8").split("\n");
  const start = lines.findIndex((l) => /^psql\s+"\$DATABASE_URL"/.test(l));
  if (start < 0) throw new Error(`no line starting with psql "$DATABASE_URL" in scripts/post-merge.sh`);
  if (!lines[start].includes(schemaRel)) throw new Error(`post-merge.sh's psql line does not apply ${schemaRel}`);
  let end = start;
  if (/\|\|\s*\{\s*$/.test(lines[start])) {
    end = lines.findIndex((l, i) => i > start && /^\}\s*$/.test(l));
    if (end < 0) throw new Error("post-merge.sh's psql failure handler `|| {` has no closing `}`");
  }
  return lines.slice(start, end + 1).join("\n");
}

const block = postMergePsqlBlock();

/** Runs the post-merge psql block in a temp dir laid out like the repo, with `sql` as db/schema.sql. */
function runBlock(db: string, sql: string): { status: number; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "post-merge-rollback-"));
  try {
    mkdirSync(join(dir, "artifacts/inventorydb/db"), { recursive: true });
    writeFileSync(join(dir, schemaRel), sql);
    // post-merge.sh records the applied version with db/record-schema.sql in the same psql call (same transaction).
    writeFileSync(join(dir, recordRel), readFileSync(recordFile, "utf8"));
    writeFileSync(join(dir, "run.sh"), `#!/bin/bash\nset -e\n${block}\n`);
    try {
      const out = execFileSync("bash", ["run.sh"], {
        cwd: dir,
        env: { ...process.env, DATABASE_URL: urlFor(db) },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
      return { status: 0, output: out };
    } catch (err) {
      const e = err as Error & { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function urlFor(db: string): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${db}`;
  return u.toString();
}

// Inject before a top-level "create table" roughly in the middle of the file, so earlier statements have run.
const lines = current.split("\n");
const creates = lines.flatMap((l, i) => (/^create table if not exists /i.test(l) ? [i] : []));
if (creates.length < 3) throw new Error("db/schema.sql has fewer than 3 top-level create table statements");
const at = creates[Math.floor(creates.length / 2)];
const firstTable = lines[creates[0]].match(/^create table if not exists\s+("?)(\w+)\1/i)?.[2];
if (!firstTable) throw new Error("could not read the first table name in db/schema.sql");
const injected = [
  `create table if not exists "post_merge_probe" ("id" text primary key);`,
  `alter table "${firstTable}" add column if not exists "post_merge_probe" text;`,
  `select 1 / 0 as post_merge_probe_failure;`,
];
const failingLine = at + injected.length; // 1-based line of the select
const broken = [...lines.slice(0, at), ...injected, ...lines.slice(at)].join("\n");

/** Tables, columns, indexes, constraints and functions in the public schema. */
async function catalog(db: string): Promise<string[]> {
  const c = new pg.Client({ connectionString: urlFor(db) });
  await c.connect();
  try {
    const { rows } = await c.query<{ k: string }>(`
      select 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable
             || ' ' || coalesce(column_default, '') as k
        from information_schema.columns where table_schema = 'public'
      union all select 'table ' || tablename from pg_tables where schemaname = 'public'
      union all select 'index ' || indexname || ' ' || indexdef from pg_indexes where schemaname = 'public'
      union all select 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
        from pg_constraint where connamespace = 'public'::regnamespace
      union all select 'function ' || p.oid::regprocedure || ' ' || md5(p.prosrc)
        from pg_proc p where p.pronamespace = 'public'::regnamespace
      order by 1`);
    return rows.map((r) => r.k);
  } finally {
    await c.end().catch(() => {});
  }
}

function diff(before: string[], after: string[]): string {
  const b = new Set(before);
  const a = new Set(after);
  const added = after.filter((k) => !b.has(k)).map((k) => `+ ${k}`);
  const removed = before.filter((k) => !a.has(k)).map((k) => `- ${k}`);
  return [...added, ...removed].slice(0, 20).join("\n      ");
}

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
const tag = `${Date.now().toString(36)}_${process.pid}`;
const existingDb = `post_merge_rollback_existing_${tag}`;
const emptyDb = `post_merge_rollback_empty_${tag}`;
const scratch = [existingDb, emptyDb];
const failures: string[] = [];
try {
  for (const db of scratch) await admin.query(`create database "${db}"`);

  const ok = runBlock(existingDb, current);
  if (ok.status !== 0) failures.push(`the unmodified schema.sql failed through post-merge.sh's psql block:\n      ${ok.output.trim()}`);

  for (const db of scratch) {
    const label = db === existingDb ? "database with the current schema" : "empty database";
    const before = await catalog(db);
    const res = runBlock(db, broken);
    const after = await catalog(db);

    if (res.status !== 3) failures.push(`${label}: expected psql to exit 3 (ON_ERROR_STOP), got ${res.status}`);
    const changes = diff(before, after);
    if (changes) failures.push(`${label}: the failed apply was not rolled back:\n      ${changes}`);
    if (!new RegExp(`psql:[^\\s:]*schema\\.sql:${failingLine}: ERROR:\\s+division by zero`).test(res.output)) {
      failures.push(`${label}: output does not name the failing line ${failingLine} of schema.sql:\n      ${res.output.trim()}`);
    }
    if (!/rolled back/i.test(res.output) || !/schema is unchanged/i.test(res.output)) {
      failures.push(`${label}: post-merge.sh did not say the schema was rolled back and is unchanged:\n      ${res.output.trim()}`);
    }
  }

  if (failures.length) {
    console.error("test-post-merge-rollback: a failing schema.sql statement is not handled safely by post-merge.sh:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exitCode = 1;
  } else {
    console.log(
      `test-post-merge-rollback: a failure at schema.sql line ${failingLine} exits 3, is named in the output, ` +
        "and leaves both an existing and an empty database unchanged",
    );
  }
} finally {
  for (const db of scratch) {
    await admin.query(`drop database if exists "${db}" with (force)`).catch((err) => {
      console.error(`test-post-merge-rollback: could not drop scratch database ${db}: ${(err as Error).message}`);
      process.exitCode = 1;
    });
  }
  await admin.end().catch(() => {});
}
