# IRL Inventory

Inventory app for IRL field hardware (SD cards, mobiles, rigs, power banks): handovers, audits, receipts and dashboards, with Google sign-in. Imported from GitHub (irl-inventory-byte/inventorydb) and moved from Vercel hosting to Replit.

## Run & Operate

- App lives in `artifacts/inventorydb` (Next.js 16 App Router, React 19, Auth.js v5). Managed with **npm** (own `package-lock.json`), not pnpm — it is excluded from the pnpm workspace in `pnpm-workspace.yaml`.
- Dev: workflow `artifacts/inventorydb: web` runs `next dev -p 5000 -H 0.0.0.0` with `AUTH_URL` derived from `$REPLIT_DEV_DOMAIN`.
- Production (Reserved VM): build `npm ci && npm run build`, run `scripts/start-prod.sh` → `npm start` on port 5000. The script sets `AUTH_URL` from the first entry of `$REPLIT_DOMAINS` (unless set) and raises Node's heap to ~75% of machine RAM.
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
- Events grow ~5 lakh rows/day (target confirmed 2026-12-04), so the events table is never read whole: `store.list("events")` throws and the store keeps no in-memory copy of it. Pages use targeted store reads (`events`, `queryEvents`, `countEvents`, `latestPerItem`, `foUse`, `fieldBoard`, `receipts`) that run as SQL in Postgres and have in-memory twins in `src/lib/store/event-query.ts` (used by tests and the Supabase/memory backends). New event-based numbers must be a new SQL aggregate of this kind, backed by an index in `db/schema.sql`. The monthly Excel's Movements sheet is capped at 100,000 rows.
- Movement counts (`countEvents`) come from running hourly totals (`event_totals`, `event_totals_hubs`; `src/lib/store/event-totals.ts`) whenever the filter allows, with part-hours at the edges counted from events. All-time counts and whole-day sender/receiver counts read smaller copies (`event_totals_all`, `event_totals_hubs_all`, `event_totals_days_from`/`_to`) that every totals change updates by the same amounts; a full rebuild refills them (briefly holding saves). The app keeps them in step inside every events/items write transaction in `PostgresBackend` (no triggers). Any code that writes events or changes an item's type outside `PostgresBackend` must call `EventTotals.markStale` (a rebuild then runs automatically). The last two days are self-checked every 10 min; admins can rebuild on `/admin/database-move`. `commitBatch` writes events then items, one after the other, on purpose. Saves lock events+items (ROW EXCLUSIVE) before touching totals and recounts take SHARE plus one advisory lock, so they queue rather than deadlock or double count; `scripts/test-event-totals.mts` checks this against Postgres.
- Field usage (dashboard most/least/never used) reads `fo_checkouts` (every FO check-out with the time the item next moved) and its per-IST-day sums `fo_use_days` (`src/lib/store/fo-checkouts.ts`), kept in step in the same `PostgresBackend` event write transactions under a per-item advisory lock. Each `fo_use_days` row also keeps the item's type and its open check-outs, so the field usage read is one index-only scan of `(item_type, day)`; item writes that change an item's type update its rows. Writes to events outside `PostgresBackend` must also call `FoCheckouts.markStale`; until a rebuild finishes, field usage is worked out from the events (slow). `scripts/test-fo-checkouts.mts` checks it against Postgres.
- Each item's newest events (`latestPerItem` for the kinds in `LATEST_KINDS` and the per-person form) and the rig field leaderboard (`fieldBoard`) come from per-item summaries (`item_latest`, `item_person_latest`, `rig_board`, `rig_board_state`; `src/lib/store/item-summaries.ts`, `rig-board.ts`), kept in step inside the events/items/qc_checks write transactions. Writes outside `PostgresBackend` must also call `ItemSummaries.markStale`. Until a rebuild finishes, reads fall back to the events (correct but very slow at scale). Rebuilds take per-item advisory locks only, so saves continue during them. `scripts/test-item-summaries.mts` checks summaries against direct reads.
- The Receipts page reads ready-made receipt rows (`receipt_heads` one per batch and item type, `receipt_search` its lower-case search text, `receipt_groups` counts per filter combination; `src/lib/store/receipt-heads.ts`), kept in step in the same write transactions (each touched batch is worked out again, under a per-batch advisory lock). Writes to events behind the app's back must also call `ReceiptHeads.markStale`; until a rebuild finishes the page reads the events directly (slow). Admins can rebuild on `/admin/database-move`; `scripts/test-receipts.mts` checks the rows against the events.
- Template literals eat backslashes: never write regex escapes such as `\d` inside SQL in a JS template string; use `[0-9]`.
- Store reads are stale-while-revalidate (`src/lib/store/cached.ts`): a kept table older than 15s is returned at once and refreshed in the background; production also refreshes kept tables every minute and preloads the main tables (not events) at startup (`src/instrumentation.ts`). Supabase is ~0.3s per request away, so never make a page wait on it when a kept copy exists.
- Production on a 2 GB VM hung twice (heap near limit, GC thrash, no crash) while events were still held in memory. Guard kept: `instrumentation.ts` exits when heap >92% for 3 min and `start-prod.sh` loops to restart.
- Hub Overview (`/dashboard/hub-overview`, every role views; IMs for their own hub city and admins upload room photos to `hub_photos`, served by `/api/hub-photo/[id]`) reads the hub Google Sheet (`HUB_SHEET_ID`, shared with the service account as Viewer). Its columns are sorted into page sections by heading words (`src/lib/hub-sheet.ts`), so new columns appear without code changes; rows match cities by name with small typos allowed.
- QC checker tracker (`/qc-tracker`, table `qc_tracker`, logic in `src/lib/qc-tracker.ts`): Ops (IC role) books rigs for an FO from People → QC sets aside QC-passed rigs and marks ready → IM records reported / handover / issued / clear out. "Assets issued" sends the rigs to the FO through `planSend` (normal event + receipt). Modelled on the user's Google Apps Script "RigFlow".
- Google OAuth client must list `<host>/api/auth/callback/google` for both the dev URL and the published URL.

## Pointers

- See the `pnpm-workspace` skill for workspace structure (applies to `lib/*` and other artifacts only).
