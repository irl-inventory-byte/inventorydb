// Brings the database at DATABASE_URL up to db/schema.sql (skipped without one). `npm run db:schema` applies it to
// the dev database; the test command runs it against a scratch database first (scripts/run-db-tests.mts).
// The file is plain "create/alter ... if not exists", so re-running it on an up-to-date database changes nothing.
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
  await client.query("set client_min_messages = warning");
  await client.query(readFileSync(file, "utf8")); // one multi-statement query: runs as a single transaction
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
