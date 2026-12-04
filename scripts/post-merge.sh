#!/bin/bash
set -e
pnpm install --frozen-lockfile
pnpm --filter db push
# Inventory app tables (plain "create ... if not exists"; safe to re-run).
psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 -c "set client_min_messages = warning" -f artifacts/inventorydb/db/schema.sql
