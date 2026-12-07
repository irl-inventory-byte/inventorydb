# Load-testing at ~15M events (5 lakh/day scale)

How the movement-totals checks were measured at full scale. Everything runs against a scratch database; drop it afterwards.

1. **Scratch copy** (~15 s): `psql -c "create database lt15m"` then `pg_dump --no-owner --no-acl heliumdb | psql -q -d lt15m`.
2. **Multiply events ×42** (~16 min insert + ~3 min indexes): save the non-primary-key `events` index definitions
   (`pg_indexes`), drop them, insert 41 copies with `LT{k}-` prefixed `event_id`/`batch_id` and `occurred_at` /
   `recorded_at` shifted back `k × 57` days (only for values in the `YYYY-MM-DDTHH:MM:SS…` format), recreate the
   indexes, `vacuum analyze events`. Run it as a background job that stays alive; a `&` subshell dies with the shell.
3. **Mark summaries stale**: `update event_totals_state set gen = gen + 1`, the same for `item_summary_state`, and
   empty `fo_checkouts` / `fo_use_days`. The production server rebuilds them on first use (~20 min totals including
   the copies fill, ~16 min field usage, ~8 min item summaries).
4. **Production build inside the workspace** (Turbopack rejects a `node_modules` outside its root): copy the app to
   a gitignored folder (e.g. `tmp/ltbuild`), symlink `node_modules`, `npm run build`, start with
   `DATABASE_URL=…/lt15m AUTH_URL=http://localhost:5099 npx next start -p 5099` under `setsid`. `next dev` timings
   are 10x slower and hide what you measure.
5. **Signed-in page loads**: mint a session cookie with `encode` from `@auth/core/jwt` (`secret: AUTH_SECRET`,
   `salt` = cookie name `authjs.session-token`, token with an admin's `email`). Add an unknown query parameter
   (`/dashboard?lt=$RANDOM`) to bypass the dashboard page cache. Time with
   `curl -w "%{time_total}"`, two loops in parallel, and prefix server log lines with timestamps to line up windows.
6. **Statement-level timing** of a check: in a `tsx` script, wrap a pool client's `query` to time each statement and
   call the private method on it. Temp tables made inside a transaction are invisible to other sessions, so measure
   their size from that same client before they are dropped.
7. **Cleanup**: stop the server (careful: `pkill -f <pattern>` also kills the shell whose command line contains the
   pattern), terminate `lt15m` backends, `drop database lt15m`, remove the build folder.

## Results (2026-12-04, 14.9M events; 2.6M + 1.0M hourly rows)
- Whole-copy comparison, row-sized keyset pages: event_totals_all ~25–45 s standalone (163–187 pieces, median
  ~90 ms, longest 0.2–0.8 s cold), temp table ~250 MB / 1.2M rows; event_totals_hubs_all ~7–9 s. The old hour-range
  pieces overshot after gaps (longest 0.65 s standalone, 3.1 s in the server).
- Pages while the comparison runs on its own: unchanged (dashboard ~0.55 s, rig dashboard ~0.58 s).
- A full repair in the server under two page-load loops: ~3.5 min; dashboards ~2.2–2.5 s meanwhile because the
  repair switches the copies off for its duration (counts add up hourly rows), not because of the comparison.
