#!/bin/bash
set -e
pnpm install --frozen-lockfile
pnpm --filter db push
# Inventory app tables (plain "create ... if not exists"; safe to re-run). Applied as one transaction (-1), so a
# statement that fails against real data rolls the whole file back instead of leaving a half-upgraded database.
# Because it is one transaction, every lock a statement takes (e.g. "alter table" or "create index" on the busy
# events tables) is held until the whole file finishes, and a statement waiting for a lock makes saves queue
# behind it. So each lock wait is capped (lock_timeout) and so is each statement (statement_timeout): a merge that
# would stall saves fails fast and rolls back instead. artifacts/inventorydb/scripts/check-schema.mts applies the
# file with these exact settings and fails if they drift apart.
# db/record-schema.sql then records which version was applied (schema_applied table, same transaction), so
# scripts/check-schema.mts can test the next schema change against exactly the version this database has.
# artifacts/inventorydb/scripts/test-post-merge-rollback.mts runs this exact psql block against a scratch database
# (keep the psql command on one line: that test reads it from the line starting with psql).
psql "$DATABASE_URL" -1 -q -v ON_ERROR_STOP=1 -v schema_file=artifacts/inventorydb/db/schema.sql -v schema_sha="$(sha256sum artifacts/inventorydb/db/schema.sql | cut -d' ' -f1)" -v git_commit="$(git rev-parse HEAD 2>/dev/null || true)" -c "set client_min_messages = warning" -c "set lock_timeout = '3s'" -c "set statement_timeout = '60s'" -f artifacts/inventorydb/db/schema.sql -f artifacts/inventorydb/db/record-schema.sql || {
  status=$?
  echo "post-merge: artifacts/inventorydb/db/schema.sql failed at the line psql names above (psql:<file>:<line>)." >&2
  echo "post-merge: the file runs as one transaction, so it was rolled back in full: the database schema is unchanged." >&2
  echo "post-merge: fix that statement (it must be safe to re-run on existing data) and merge again." >&2
  exit $status
}
