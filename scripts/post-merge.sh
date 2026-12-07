#!/bin/bash
set -e
pnpm install --frozen-lockfile
pnpm --filter db push
# Inventory app tables (plain "create ... if not exists"; safe to re-run). Applied as one transaction (-1), so a
# statement that fails against real data rolls the whole file back instead of leaving a half-upgraded database.
psql "$DATABASE_URL" -1 -q -v ON_ERROR_STOP=1 -c "set client_min_messages = warning" -f artifacts/inventorydb/db/schema.sql
