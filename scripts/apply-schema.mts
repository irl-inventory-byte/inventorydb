// Brings the database at DATABASE_URL up to db/schema.sql (skipped without one). `npm run db:schema` applies it to
// the dev database; the test command runs it against a scratch database first (scripts/run-db-tests.mts).
// The file is plain "create/alter ... if not exists", so re-running it on an up-to-date database changes nothing.
// The applied version is recorded in schema_applied in the same transaction (like scripts/post-merge.sh), so
// scripts/check-schema.mts can test the next schema change against the version this database has.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const file = fileURLToPath(new URL("../db/schema.sql", import.meta.url));

if (!process.env.DATABASE_URL) {
  console.log("apply-schema: skipped (no DATABASE_URL)");
  process.exit(0);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  const sql = readFileSync(file, "utf8");
  let commit = "";
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    // not a git checkout: record without a commit
  }
  await client.query("set client_min_messages = warning");
  await client.query("begin");
  try {
    await client.query(sql); // the whole file, in the same transaction as the record below
    await client.query(
      `insert into schema_applied (sha256, git_commit, applied_by, schema_sql) values ($1, $2, 'apply-schema', $3)
       on conflict (sha256) do update
         set last_applied_at = now(), git_commit = excluded.git_commit, applied_by = excluded.applied_by`,
      [createHash("sha256").update(sql).digest("hex"), commit, sql],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
  console.log("apply-schema: db/schema.sql applied");
} catch (err) {
  console.error(`apply-schema: could not apply db/schema.sql to DATABASE_URL: ${(err as Error).message}`);
  console.error(
    'Fix the database (or schema.sql), then apply it by hand with:\n' +
      '  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f artifacts/inventorydb/db/schema.sql\n' +
      "The database tests stop here because they would fail on missing tables or columns.",
  );
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
