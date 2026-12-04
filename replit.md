# IRL Inventory

Inventory app for IRL field hardware (SD cards, mobiles, rigs, power banks): handovers, audits, receipts and dashboards, with Google sign-in. Imported from GitHub (irl-inventory-byte/inventorydb) and moved from Vercel hosting to Replit.

## Run & Operate

- App lives in `artifacts/inventorydb` (Next.js 16 App Router, React 19, Auth.js v5). Managed with **npm** (own `package-lock.json`), not pnpm — it is excluded from the pnpm workspace in `pnpm-workspace.yaml`.
- Dev: workflow `artifacts/inventorydb: web` runs `next dev -p 5000 -H 0.0.0.0` with `AUTH_URL` derived from `$REPLIT_DEV_DOMAIN`.
- Production (Reserved VM): build `npm ci && npm run build`, run `scripts/start-prod.sh` → `npm start` on port 5000. The script sets `AUTH_URL` from the first entry of `$REPLIT_DOMAINS` (unless set) and raises Node's heap to ~75% of machine RAM — the app keeps the full events history in memory and crashed with the default heap limit.
- Install deps: `cd artifacts/inventorydb && npm ci`.

## Stack

- Data: `STORE=supabase` plus `DATABASE_URL` → `SwitchingBackend` (`src/lib/store/switching.ts`): Supabase until an admin switches on `/admin/database-move`, then Replit Postgres (`src/lib/store/postgres.ts`, schema `db/schema.sql`). The choice is the `store_switch` row in Replit Postgres. Dev switched 2026-12-02; production switched 2026-12-03 11:23 IST (Supabase frozen at that moment as a backup). Event/item timestamps are IST strings (+05:30), so compare times as dates, not text.
- Google service account reads lookup sheets (SD cards, mobiles, rigs) and receipts.
- Auth: Auth.js Google provider; only emails in the `users` table can sign in. Middleware is `src/proxy.ts` (Next 16 name).

## Architecture decisions

- Database move (requested 2026-12-02, no events may be lost): the deployed app copies its own data (Publish only carries schema; agents must not write to the production DB). Switch holds saves (in-memory gate, single VM process), copies the last changes, checks every table, and only then flips; Supabase is left untouched as a backup. No triggers/functions in Replit Postgres (Publish drops them).
- Next was bumped 16.3.6 → 16.4.6 because Replit's package firewall blocks 16.3.x (critical CVE).
- The template API server artifact was removed because it claimed the `/api` path, which the Next app needs (`/api/auth/*`, `/api/docs/*`).
- `AUTH_URL` is required on Replit: behind the proxy, Next sees `0.0.0.0:5000` as its origin, which broke the sign-in `callbackUrl`.

## Gotchas

- Read `artifacts/inventorydb/AGENTS.md`: this Next version has breaking changes; consult `node_modules/next/dist/docs` before changing code.
- `@vercel/analytics` is inactive off Vercel; left in place.
- One Node process serves every user on the VM, so heavy pages block others. The dashboard result is reused for 60s per user + filters and cleared on any write (`src/lib/page-cache.ts`). Event rows from the store are shared objects: never mutate them.
- The dashboard page cache is also stale-while-revalidate (`cachedRender` `staleMs`, 10 min): an older result is shown at once and re-rendered via `after()`, so the render function must take the login as an argument, never read cookies/headers.
- Parse event times with `eventTime(row)` (`src/lib/time.ts`, cached on the row under a symbol) and look up items' latest events with `lastEventsById`; avoid building maps over the whole events history per request.
- Store reads are stale-while-revalidate (`src/lib/store/cached.ts`): a kept table older than 15s is returned at once and refreshed in the background; production also refreshes kept tables every minute and preloads the main tables at startup (`src/instrumentation.ts`). Supabase is ~0.3s per request away, so never make a page wait on it when a kept copy exists.
- Production on a 2 GB VM hung twice (heap near limit, GC thrash, no crash). Guard: `instrumentation.ts` exits when heap >92% for 3 min and `start-prod.sh` loops to restart. Real fix is a ≥4 GB machine (user's choice in Publishing).
- Google OAuth client must list `<host>/api/auth/callback/google` for both the dev URL and the published URL.

## Pointers

- See the `pnpm-workspace` skill for workspace structure (applies to `lib/*` and other artifacts only).
