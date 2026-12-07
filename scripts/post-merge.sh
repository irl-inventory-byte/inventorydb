#!/bin/bash
set -e
pnpm install --frozen-lockfile
pnpm --filter db push
# Inventory app tables (plain "create ... if not exists"; safe to re-run). Applied as one transaction (-1), so a
# statement that fails against real data rolls the whole file back instead of leaving a half-upgraded database.
# artifacts/inventorydb/scripts/test-post-merge-rollback.mts runs this exact psql block against a scratch database.
psql "$DATABASE_URL" -1 -q -v ON_ERROR_STOP=1 -c "set client_min_messages = warning" -f artifacts/inventorydb/db/schema.sql || {
  status=$?
  echo "post-merge: artifacts/inventorydb/db/schema.sql failed at the line psql names above (psql:<file>:<line>)." >&2
  echo "post-merge: the file runs as one transaction, so it was rolled back in full: the database schema is unchanged." >&2
  echo "post-merge: fix that statement (it must be safe to re-run on existing data) and merge again." >&2
  exit $status
}
