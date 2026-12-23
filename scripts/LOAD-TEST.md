# Load-testing at ~15M events (5 lakh/day scale)

How the movement-totals checks were measured at full scale. Everything runs against a scratch database; drop it afterwards.

1. **Scratch copy** (~15 s): `psql -c "create database lt15m"` then `pg_dump --no-owner --no-acl heliumdb | psql -q -d lt15m`.
2. **Multiply events ×42** (~16 min insert + ~3 min indexes): save the non-primary-key `events` index definitions
   (`pg_indexes`), drop them, insert 41 copies with `LT{k}-` prefixed `event_id`/`batch_id` and `occurred_at` /
   `recorded_at` shifted back `k × 57` days (only for values in the `YYYY-MM-DDTHH:MM:SS…` format), recreate the
   indexes, `vacuum analyze events`. Run it as a background job that stays alive; a `&` subshell dies with the shell.
   The copies land next to their originals (each event's 41 copies side by side), so a batch's or a day's events are
   spread over the whole table: reads by batch or time range are ~8x more random than in real data, where events are
   written in time order. `cluster events using events_occurred_at_idx` (~5 min) puts them back in time order.
3. **Mark summaries stale**: `update event_totals_state set gen = gen + 1`, the same for `item_summary_state`, and
   empty `fo_checkouts` / `fo_use_days`. The production server rebuilds them on first use (~20 min totals including
   the copies fill, ~16 min field usage, ~8 min item summaries).
4. **Production build inside the workspace** (Turbopack rejects a `node_modules` outside its root): copy the app to
   a gitignored folder (e.g. `tmp/ltbuild`), symlink `node_modules`, `npm run build`, start with
   `DATABASE_URL=…/lt15m AUTH_URL=http://localhost:5099 NODE_OPTIONS=--max-old-space-size=8192 npx next start -p 5099`
   under `setsid` (the cache-busting dashboard loops of step 5 fill the page cache with ~200 renders of ~10–13 MB
   each, which overruns the default heap). `next dev` timings are 10x slower and hide what you measure.
5. **Signed-in page loads**: mint a session cookie with `encode` from `@auth/core/jwt` (`secret: AUTH_SECRET`,
   `salt` = cookie name `authjs.session-token`, token with an admin's `email`). Add an unknown query parameter
   (`/dashboard?lt=$RANDOM`) to bypass the dashboard page cache. Time with
   `curl -w "%{time_total}"`, two loops in parallel, and prefix server log lines with timestamps to line up windows.
6. **Statement-level timing** of a check: in a `tsx` script, wrap a pool client's `query` to time each statement and
   call the private method on it. Temp tables made inside a transaction are invisible to other sessions, so measure
   their size from that same client before they are dropped.
7. **Saves alongside**: `DATABASE_URL=…/lt15m npx tsx scripts/load-test-saves.mts saves.jsonl stop-file` (run one
   to three at once, stop them by creating the stop file) alternates new check-outs of 1–5 items with note edits of a
   handover from 1–60 days ago, one JSON line per save with its time in ms. It talks to the database directly, so it
   measures the save transactions, not the page around them. `MODE=small` makes only the small check-outs,
   `MODE=big` big handovers (`BIG`=200 picked items, then that handover given to another FO, as a receipt edit),
   `MODE=big-new` only the big check-outs, `MODE=big-mixed` a big check-out then a receipt edit of it that also adds
   `ADD`=150 rows of other items to the same handover (one upsert; `MIXED_EDIT`=`recorded_by` (default) or `note` is
   changed on the stored rows; its line also has `insert`, `wait` and `held`: ms inserting the new rows, asking for
   the per-item locks, and from getting them to the commit). The same `ITEMS_SEED` (and `ITEMS`, default 500) makes
   several loops pick the same items, so big and small saves of the same items can run against each other; with
   `FOLLOW=<file>` shared by all loops, the small loops check out items of whatever big save is running (so `ITEMS`
   can be every item, keeping the big saves' items uncached). Every line also has `st`: the save's ms per kind of
   statement (field usage `foGone` / `foCompute` / `foZero`, `spans`, `summaries`, `receipts`, `totals`, `insert`,
   `other`, which includes waiting for item locks). For long runs, start
   `DATABASE_URL=…/lt15m npx tsx scripts/load-test-table-stats.mts stats.jsonl stop-file` beside them: every `EVERY`
   (60) s it logs live / dead rows, HOT updates, heap and index size and autovacuum runs of the tables saves rewrite,
   today's field usage rows, and two probes over a fixed pick of items (the zero-use day rows lookup and the items'
   check-out history, with page reads). `scripts/load-test-spans.mts` times the spans upkeep alone for `N` items
   (rolled back), with `PAST` made-up day rows per item per day added to the current 128-day block first;
   with `KEEP=1` (`N=0` = every item) it keeps those rows and rewrites the items' spans afresh, so the database holds a
   full block of 5 lakh/day history (`PAST=25` ≈ 2,000 day rows per item, ~28 min). `scripts/load-test-spans-check.mts`
   runs the daily spans check (`FoCheckouts.checkSpans`) once and logs each piece (items, ms, page reads; `COLD=1`
   pushes the tables out of shared buffers first).
8. **Rebuilds alongside**: `DATABASE_URL=…/lt15m npx tsx scripts/load-test-rebuilds.mts rebuild.jsonl` forces the
   receipts and field usage rebuilds at once (as two server processes would) and logs every step that holds saves
   (`ms` from asking to commit, `work` the part spent holding saves). Start the save loops ~20 s earlier. Killing it
   mid-rebuild is fine: the next run starts fresh side copies.
9. **Small check-outs during a big handover** (regression check, ~2 min): after steps 1–3 with the kept tables
   built at full size (an empty `fo_checkouts` makes field usage, the slow part, look cheap), run
   `DATABASE_URL=…/lt15m npx tsx scripts/load-test-big-handover.mts big.jsonl`. It saves `ROUNDS` (8) new
   check-outs of `BIG` (300) items and, during each, two loops of small check-outs of 1–3 of those same items, and
   prints the small saves' times by what the big save was doing when they started: its events insert (no item
   locks yet), its `held` part (item locks taken: field usage, item summaries, receipts, totals) or its items write;
   plus a quiet baseline and the big saves' own phases with their slowest statements. It exits 1 with
   `REGRESSION` when the median small check-out of any phase is over `LIMIT_MS` (1,000). Results below.
10. **Cleanup**: stop the server (careful: `pkill -f <pattern>` also kills the shell whose command line contains the
   pattern), terminate `lt15m` backends, `drop database lt15m`, remove the build folder.

## Results (2026-12-04, 14.9M events; 2.6M + 1.0M hourly rows)
- Whole-copy comparison, row-sized keyset pages: event_totals_all ~25–45 s standalone (163–187 pieces, median
  ~90 ms, longest 0.2–0.8 s cold), temp table ~250 MB / 1.2M rows; event_totals_hubs_all ~7–9 s. The old hour-range
  pieces overshot after gaps (longest 0.65 s standalone, 3.1 s in the server).
- Pages while the comparison runs on its own: unchanged (dashboard ~0.55 s, rig dashboard ~0.58 s).
- A full repair in the server under two page-load loops: ~3.5 min; dashboards ~2.2–2.5 s meanwhile because the
  repair switches the copies off for its duration (counts add up hourly rows), not because of the comparison.

## Jobs that hold saves under a steady stream of saves (2026-12-08)
`scripts/load-holds.mts` (against a scratch copy: `DATABASE_URL=…/lt<name>`) runs a full movement-totals rebuild, an
hour repair (checkRecent), a copy repair (checkCopies, 3,000 rows wrong) and the zero-row prune twice: with no saves,
then while 4 saver loops (another process's pool) write handovers and edits. `SAVE_GAP_MS` paces the loops;
`HOLD_WAITS=none` makes every hold wait without limit from the first try (as before the bounded tries), to compare.

Every job that holds saves (totals rebuild pieces, receipts and field usage rebuilds: hold-saves.ts) logs what that
cost when it ends, and warns when a hold needed the unbounded last try, the sign of a job starved by saves:
```
[event totals] recounted 65 pieces in 22 s: held saves 65 times, at most 208 ms; waited for its turn at most 524 ms (14601 ms in all), 54 lock-wait retries, 0 unbounded waits
[event totals] 1 of 59 holds of saves needed the unbounded wait (recounted 59 pieces in 6 s): saves hardly paused
[event totals] removed 37 zero rows from the copies in 0.2 s, longest delete 4 ms (saves not held): 4 writes without holding saves, 0 retried
```
Fills, repairs and the prune no longer hold saves (they write differences row by row); their row-lock retries are
counted as "writes … retried".

Dev database copy (355k events, 65 rebuild pieces), seconds quiet → saving; holds / lock-wait retries / unbounded
waits / total wait for its turn of the rebuild while saving:

| saves (events/day) | waits | full rebuild | hour repair | copy repair | prune | rebuild holds / retries / unbounded / wait |
|---|---|---|---|---|---|---|
| ~5 lakh (gap 2000) | bounded | 7.4 → 7.0 | 0.9 → 0.8 | 2.3 → 2.3 | 0.2 → 0.2 | 65 / 0 / 0 / 0.2 s |
| ~24 lakh (gap 300) | bounded | 6.5 → 7.6 | 0.8 → 0.9 | 2.3 → 2.2 | 0.2 → 0.2 | 65 / 0 / 0 / 1.0 s |
| ~104 lakh (gap 0) | bounded | 8.0 → 29.6 | 0.9 → 6.7 | 2.2 → 18.5 | 0.1 → 1.2 | 65 / 54 / 0 / 15.6 s |
| ~113 lakh (gap 0) | none | 7.5 → 23.1 | 0.9 → 6.2 | 2.3 → 19.2 | 0.2 → 0.8 | 65 / – / – / 7.0 s |

- Every job finished in every run; no save failed (save p99 ~0.2–0.3 s, max ≤ 0.5 s at ~100 lakh/day). Across
  repeated runs at least one rebuild hold in ~65 needed the unbounded last try now and then (0–1 per run); none
  waited longer than ~1.1 s.
- At 5 and ~24 lakh/day the bounded tries cost nothing: no retries, rebuilds within run-to-run noise. Only with saves
  back to back (~20x the target; the database busy with saves the whole time) do they add waiting: ~15 s over a
  rebuild against ~7 s with one unbounded wait, so the rebuild took ~30 s instead of ~23 s. Repairs and the prune
  slow down just as much in both modes: that is the busy database, not lock waits (they hold no saves).
- Not measured at 15M events, where a rebuild piece holds saves longer; the retries depend on how long saves take,
  not on table size.

## Results (2026-12-07, 14.9M events): repair with pages kept on the copies during the comparison
Setup as above (multiply ~4 min here; totals rebuild + copies fill 9 min, item summaries 14 min). Corrupted on
purpose: one `event_totals_all` row +7, one `event_totals_hubs_all` row −3, and a bogus per-day row for today in
`event_totals_days_from` (so the 10-minute check finds it and runs `repair`, which compares the all-time copies
too). Two `/dashboard` loops ran throughout (2,873 loads, all 200).

| Window | Loads | Median | p90 | Max |
|---|---|---|---|---|
| Idle, before any check (04:49–04:55) | ~1,450 | ~0.47 s | ~0.62 s | 1.06 s |
| Check of the last two days, finding the bad day (04:55–04:59:45) | ~1,050 | ~0.55 s | — | 1.88 s |
| Repair: compare `event_totals_hubs_all` (18.5 s, 61 pieces) | 62 | 0.55 s | 0.70 s | 0.91 s |
| Repair: compare `event_totals_all` (92 s, 295 pieces, longest 1.6 s) | 272 | 0.65 s | 0.83 s | 1.12 s |
| Repair: writing the differences (~0.2 s, copies off) | 2 | 0.64 s | — | 0.64 s |
| Whole repair (111 s) | 336 | 0.62 s | 0.82 s | 1.12 s |
| After (05:02–05:04) | 452 | 0.54 s | 0.70 s | 1.19 s |

- The repair took 111 s, held saves at most 79 ms, and left all copies equal to the hourly tables (bogus row at 0).
- Dashboards stayed at ~0.55–0.65 s for the whole repair (previously ~2.2–2.5 s): the comparison's own disk reads
  add ~0.1–0.15 s to the median over idle, the copies-off window is too short to see.
- The all-time comparison takes ~3.5x longer inside the server than standalone (92 s vs ~26 s) because it gives way
  to queued page loads.

## Results (2026-12-07, 14.9M events): comparison reads disk-block ranges instead of primary-key pages
The whole-copy comparison now reads each table a range of its disk blocks at a time (TID range scan, 16–512
blocks per piece, aimed at ~80 ms) instead of keyset pages of the primary key. At this scale `event_totals` is
539 MB but its primary key 972 MB, and keyset pages read both in index order: ~226k blocks through the 128 MB
shared buffers per comparison, evicting the dashboards' data. Block ranges read the heap once in disk order:
~83k blocks. Setup as above (multiply ~6 min, totals + copies 4 min, item summaries 11 min, field usage 9 min);
the same three corrupted rows; two `/dashboard` loops throughout (all 200).

| Window | Loads | Median | p90 | Max |
|---|---|---|---|---|
| Idle (first server, 05:44–05:55) | 3,880 | 0.303 s | 0.370 s | 1.43 s |
| Idle (second server, before its check) | 679 | 0.308 s | 0.397 s | 0.69 s |
| Repair: compare `event_totals_hubs_all` (3.1 s, 38 pieces, longest 68 ms) | 26 | 0.307 s | 0.363 s | 0.39 s |
| Repair: compare `event_totals_all` (23 s, 171 pieces, longest 301 ms) | 134 | 0.314 s | 0.378 s | 0.62 s |
| Whole repair (27 s) | 160 | 0.313 s | 0.378 s | 0.62 s |

- Dashboard median during the repair is within ~3% of idle (previous run: 0.62 vs 0.47 s, +32%); the repair took
  27 s instead of 111 s and held saves at most 208 ms. All copies equal the hourly tables afterwards.
- An intermediate try with up to 1,024 blocks per piece (~100 ms target) gave a 37 s repair, longest piece 713 ms,
  median 0.323 s: a big range that was fast when cached overshoots several times under page load, hence the
  smaller cap.
- Standalone under the same page load: `event_totals_all` 13–14 s, 170 pieces, longest 175 ms (keyset pages: up
  to 40,000 rows, longest 1.6 s in the server).
- A comparison run from a separate process (step 6) does not give way to the server's queued pages, so dashboards
  slow to 1.8–3 s while it runs; time pages only against the in-server repair.
## Results (2026-12-07, 14.9M events): handover saves during a real repair
Same setup and corruption as above (an all-time row +7, an all-time hubs row −3, a bogus per-day row for today), two
`/dashboard` loops, and the save script from step 7 running throughout. Runs with one save loop (~2 saves/s) and
with three at once (~4.4 saves/s; the new check-outs alone add events at about 5 lakh/day) with timing logs added to the
build's hold (lock wait per try, time holding). ~7,900 saves in all, **none failed**; after each run every copy equalled
its hourly table (row-by-row comparison of all four), and the repairs recounted no hours, so the hourly rows matched the
events for the two days the saves landed in.

Three save loops (save times in ms; "new" = a check-out of 1–5 items, "edit" = a note edit of a whole past handover):

| Window | New: median / p90 / max | Edit: median / p90 / max | Dashboard median / max |
|---|---|---|---|
| Before the repair (12 min, incl. a clean two-day check and a prune) | 148 / 449 / 20,704 | 233 / 965 / 15,705 | 0.40 s / 8.0 s |
| Compare `event_totals_hubs_all` (12.7 s) | 200 / 439 / 664 | 218 / 632 / 955 | 0.46 s / 0.79 s |
| Compare `event_totals_all` (79 s) | 194 / 542 / 4,769 | 322 / 1,022 / 9,793 | 0.45 s / 1.08 s |
| Writing the differences (8.7 s, copies off) | 1,298 / 2,549 / 2,549 | 1,601 / 2,650 / 2,650 | 2.5 s / 2.9 s |
| After (3 min) | 160 / 397 / 6,388 | 256 / 1,206 / 10,406 | 0.41 s / 2.7 s |

One loop: the repair took 58 s; saves during the comparison were new 113 ms / edit 222 ms median (no change from
before); the write phase took 2.7 s and the one save in it 2.3 s; dashboards 0.33 s median, 2.5 s in the write phase.

What this shows:
- **The comparison doesn't slow saves.** Medians move ~50 ms (the comparison's disk reads), no save fails.
- **The write phase does, by 1–2.5 s, and keeps the copies off far longer than without saves** (8.7 s instead of
  ~0.2 s). With saves always in flight, every one of the bounded lock tries (25/50/100/200 ms) times out, so each of
  the four held transactions (three differing rows in their own chunk, then "copies usable") ends in the unlimited
  try: it waited 0.36–1.23 s for the saves already writing, and new saves queued behind it. Each hold took ~1.1–2.5 s
  from first try to commit (`held saves at most` 2.3–2.5 s in all three repairs); the work itself was 9–106 ms.
  Dashboards in those 8.7 s add up hourly rows (~2.5 s).
- **The multi-second saves are not the repair's**: they happen as often before and after it. A note edit of a big
  past handover (300–650 events) takes 5–15 s at 15M events, because an edit recomputes field usage for its items from
  the handover's time on (an edit of a handover a few years back took ~150 s). It holds the hot totals rows and the
  per-item field usage locks meanwhile, so saves touching the same rows or items wait for it (seen in `pg_locks`:
  a new check-out's totals update waiting on an edit's transaction, which waited on another edit's item lock).
  Changed since (not yet re-measured at 15M): an edit that changes no counted column (only the note or
  `recorded_at`) no longer touches the totals rows or recomputes field usage; it only refreshes the event copies
  in the item summaries and the receipt rows of its handover. Edits that change items, people, hubs, actions or
  times still do both. So the "Edit" columns in these tables show the old behaviour.

### Change after these results: one held write, no copies-off window
- A repair (or fill) whose differences fit in one chunk (`FIX_CHUNK`, 2,000 rows; the repairs above had 3) now
  writes them and marks the copies usable in **one** transaction that holds saves. That is atomic, so `copies_built`
  is never set false and dashboards keep reading the copies throughout (no ~2.5 s window). A repair that also
  recounts hours holds saves twice (hour fixes, then the copies); before, it was once per chunk plus once for the mark.
- Before each lock try, a hold first waits for the saves writing at that moment by polling `pg_locks` (no lock
  request, so new saves are not queued behind it), then tries with the bounded waits. The final unlimited try can no
  longer queue saves behind a multi-second edit that was already running.
- Re-measured at 15M (next section): the write phase took 0.8 s with one hold, saves were blocked for ~40 ms, and
  dashboards stayed at their idle ~0.5 s throughout. The expected ~0.4–1.2 s of queued saves did not happen: the
  time went into the `pg_locks` wait, which queues nothing, and the first 25 ms try then got the lock.

## Results (2026-12-07, 14.9M events): saves during a real repair, after the one-held-write change
Same run as the section above: same corruption (an all-time row +7, an all-time hubs row −3, a bogus per-day row for
today), three save loops (~4.1 saves/s) and two `/dashboard` loops, and timing logs added only to the build's copy of
the hold. This setup took: multiply ~10 min; totals rebuild + copies fill 20 min, item summaries 11 min, field usage
36 min (spans 13 min of it). The loops started while the field usage spans were still filling, so that stretch is a
separate row. 5,141 saves and 5,426 dashboard loads, **none failed**. Afterwards all four copies equalled their
hourly tables row by row, `copies_built` stayed true, and the bogus row was at 0. No hours were recounted, so the
repair held saves only once.

Save times in ms, counting each save in every window it overlaps:

| Window | New: median / p90 / max | Edit: median / p90 / max | Dashboard median / p90 / max |
|---|---|---|---|
| Before, field usage spans still filling (10 min) | 644 / 1,936 / 18,484 | 800 / 3,537 / 33,938 | 0.66 s / 0.92 s / 10.3 s |
| Before, quiet (11 min, incl. the daily and two-day checks) | 217 / 567 / 11,023 | 321 / 1,256 / 14,694 | 0.49 s / 0.70 s / 3.2 s |
| Compare `event_totals_hubs_all` (14.4 s, 54 pieces) | 331 / 1,373 / 1,555 | 488 / 1,614 / 1,856 | 0.50 s / 0.73 s / 0.86 s |
| Compare `event_totals_all` (96.4 s, 303 pieces, longest 0.7 s) | 279 / 664 / 8,047 | 341 / 1,311 / 9,379 | 0.51 s / 0.72 s / 1.85 s |
| Writing the differences (0.8 s, copies stay on) | 724 / 820 / 820 (3) | 332 / 454 / 454 (2) | 0.67 s / — / 0.76 s (4) |
| Whole repair (111.7 s) | 284 / 706 / 8,047 | 344 / 1,356 / 9,379 | 0.51 s / 0.73 s / 1.85 s |
| After (4.5 min) | 262 / 662 / 10,462 | 373 / 1,514 / 14,468 | 0.51 s / 0.71 s / 2.8 s |

The single hold, from the build's timing log:
- It waited 705 ms in `pg_locks` for the saves already writing. This queues nothing. Two check-outs (724 and 820 ms)
  were writing then. They had started before the repair's writes and finished before it asked for the lock, so the
  repair did not slow them. They are the ones in the "Writing" row.
- The first bounded try (25 ms) got the lock after 20 ms. The writes plus marking the copies usable took 18 ms, and
  the whole try including the commit took 66 ms. In all, `held saves at most 771 ms`. That figure includes the
  `pg_locks` wait, during which saves were not blocked.
- The two saves that started while the lock was requested or held took 96 and 209 ms (normal times).
- Before this change: four holds, each ending in an unlimited try that queued saves for 0.4–1.2 s, with the copies
  off for 8.7 s. Saves then took 1.3–1.6 s (median) and dashboards ~2.5 s.

What this shows:
- **The write phase no longer slows saves or dashboards.** Saves were blocked for ~40 ms, not ~9 s, and dashboards
  stayed at ~0.5 s for the whole repair (previously ~2.5 s during the write).
- The comparison still adds ~50–150 ms to median saves, about as much as the earlier run. Saves in this run are
  slower than in the earlier one across all windows, including before the repair.
- Multi-second saves are still note edits of big past handovers (same before, during and after), not the repair.

### Later change: differences are written without holding saves
- Bigger differences (a first fill of empty copies, the zero-row prune's deletes) still took one hold per 2,000-row
  chunk, and under constant saving each hold ended in the unlimited try, so N chunks queued saves N times.
- Repairs, fills and prunes now write their differences in short transactions that take only the rows' own locks
  (`applyingDifferences`): a difference is an amount added to a row, as every save's change is, so the two commute,
  and a prune's `delete ... and n = 0` re-reads each row under its lock. Each try waits at most 50–400 ms for a row a
  save is writing (below the 1 s deadlock_timeout), then rolls back and retries. Chunks are sized by time (20–100 ms,
  100–2,000 rows). Saves of other rows never wait; a save of the same row waits at most one chunk.
- Only a recount from the events (full rebuild, one day per hold) still holds saves.
- The results just above measured the one-held-write version, before this change. A repair's writes were
  re-measured at 15M in the next section; fills and prunes under saves have not been.

## Results (2026-12-07, 14.9M events): note edits no longer redo field usage; totals taken last
An event save now recomputes field usage only for events whose item, time, action, status, FO or hubs changed, and
writes the totals as one net change at the very end of the transaction (an edit that changed no counted column
writes no totals row). Setup as above (totals filled with one `group by` straight into the tables, ~3 min; field
usage rebuilt by the app, ~11 min). Three save loops, 6 min each, old code (from git) and new code alternated on the
same database. Save times in ms; "lock waits" = ungranted `pg_locks` entries, sampled every second.

| Run | New: median / p90 / p99 / max | Edit: median / p90 / p99 / max | Edits > 1 s | Samples with lock waits |
|---|---|---|---|---|
| Old code (cold cache) | 166 / 509 / 5,468 / 60,143 | 237 / 1,347 / 8,760 / 41,711 | 88 of 594 | 144 of 349 |
| New code | 136 / 488 / 2,723 / 9,112 | 23 / 83 / 357 / 864 | 0 of 1,323 | 1 of 350 |
| Old code (warm) | 166 / 414 / 1,226 / 14,068 | 259 / 1,075 / 4,388 / 14,619 | 90 of 829 | 85 of 350 |
| New code again | 108 / 386 / 3,134 / 12,631 | 22 / 80 / 404 / 1,123 | 3 of 1,336 | 1 of 351 |

- Edits of 300+ events: old 8–14.6 s, new 0.4–0.6 s. The new code got ~60% more saves through in the same time.
- No save failed. Afterwards, everything the saves touched (3,869 items, 1,234 hours) recounted straight from the
  events equalled `fo_checkouts` (2.18M rows), `fo_use_days` (2.15M) and `event_totals`; all four copies equalled
  the hourly rows.
- The remaining slow check-outs (p99 ~3 s) come in one ~70 s burst every ~10 min with no lock waits at all
  (autovacuum / disk stalls of the scratch database), not from saves waiting on each other.
- Gotcha: the index definitions saved from `pg_indexes` have no trailing `;`; without one psql fails them all
  and every later step crawls (field usage rebuild stuck on its first piece).

## Results (2026-12-07, 14.9M events): saves during a repair that also fixes hourly rows
Same setup as above (multiply ~8 min; totals rebuild + copies fill 15 min, field usage 21 min incl. spans 6 min,
item summaries ~55 min in all: it ran alongside save loops and started over after the crash noted at the end), timing logs added only to the build's copy
(`[LT check]` start/end of each check, `[LT repair]` phases, `[LT apply]` every write try). Three save loops and two
`/dashboard` loops; the save loops ran at ~2.8 saves/s (~4.2 new events/s, ~3.6 lakh/day): saves were slower than in
the runs above across all windows, so the loops managed fewer. 2,738 saves and ~4,700 dashboard loads,
**none failed**.

Corrupted on purpose, after a clean two-day check (4 s) and a prune: the usual three (an `event_totals_all` row +7, an
`event_totals_hubs_all` row −3, a bogus per-day row for today in `event_totals_days_from`), plus wrong hourly rows in
the current IST hour, where the saves were landing: an `event_totals` row of the save script's check-outs +4, and a
bogus `event_totals_hubs` row (n = 2). The next 10-minute check found the hour and ran `repair`, which wrote twice:
the hour fixes, then the copies.

| Window | New: median / p90 / max | Edit: median / p90 / max | Dashboard median / p90 / max |
|---|---|---|---|
| Before (11.5 min, incl. a clean two-day check and a prune) | 357 / 792 / 25,234 | 474 / 2,235 / 27,691 | 0.50 s / 0.67 s / 3.6 s |
| Two-day check finding the hour (5.5 s) | 298 / 848 / 848 | 653 / 1,380 / 4,535 | 0.52 s / 0.70 s / 0.74 s |
| Hour fixes: read the difference + write (0.33 s) | 3,349 (2) | 4,535 (2) | 0.48 s / — / 0.50 s (4) |
| Compare `event_totals_hubs_all` (14.1 s, 54 pieces) | 717 / 3,153 / 3,349 | 624 / 4,535 / 5,442 | 0.59 s / 0.83 s / 1.03 s |
| Compare `event_totals_all` + per-day (89.6 s, 290 pieces, longest 1.3 s) | 576 / 1,881 / 5,747 | 747 / 2,900 / 15,188 | 0.52 s / 0.70 s / 3.9 s |
| Copies: write (0.22 s) | 5,505 (2) | 2,246 (1) | 0.60 s / — / 0.72 s (4) |
| Whole repair (109.6 s from check start) | 555 / 1,881 / 5,747 | 653 / 2,900 / 15,188 | 0.52 s / 0.71 s / 3.9 s |
| After (4 min) | 413 / 1,019 / 5,505 | 592 / 2,361 / 9,281 | 0.51 s / 0.67 s / 1.1 s |

The two writes, from the build's timing log (neither holds saves any more, so there is no `pg_locks` wait):
- Hour fixes: the difference (2 rows, one per hourly table) was read in 126 ms without locks. The write got its row
  locks on the **first try** (50 ms limit, no timeout): 200 ms from `begin` to the end of the work, commit 39 ms. Rows
  were locked for at most ~190 ms (first write to commit, including deleting that hour's rows left at 0, which
  removed the bogus hubs row).
- Copies: compared in 104 s in all; the 3 differing rows were written on the **first try**: 215 ms from `begin`
  (the first write ran ~160 ms in, the gap being the busy server's event loop), commit 4 ms, so the rows were locked
  ~55 ms. The copies stayed in use throughout (`copies_built` never false).
- The saves counted in the two write rows are long saves already running: the 3.3 s / 3.1 s check-outs ended 0.4–0.6 s
  after a 4.5 s note edit of a 50-event handover that had started 1.5 s before the hour fixes, and the 5.5 s / 2.2 s
  saves around the copies write started 2–3.5 s before it. The next saves (a 9.3 s edit of a 29-event handover
  starting 0.5 s after the copies commit, and a 3.6 s check-out behind it) began after the writes had committed, so
  they cannot have waited for them; such saves appear in the before window too. Only a save of the same hourly row
  (same hour, people, hub, type, recorder) could have waited for the hour-fix write, for at most ~0.2 s. The copy rows
  mended (receive rows and the bogus per-day row) are not touched by check-outs or note edits.

Afterwards (loops stopped): both hourly tables equalled the events over **every** hour (`totalsMatchEvents`,
142 s), all four copies equalled their hourly tables row by row (`totalsCopiesMatch`), the bogus rows were at 0 /
gone, and `copies_built` was true.

What this shows:
- **A repair that also fixes hours does not slow saves or dashboards.** Both writes got their locks on the first try
  and held rows for ~0.2 s and ~0.06 s; dashboards stayed ~0.5 s in every window, as before the repair.
- The comparison adds ~100–250 ms to median saves, a little more than in earlier runs; the multi-second saves are
  note edits of past handovers and the check-outs waiting behind them, the same before, during and after.

Gotcha found on the way: the first try of this run crashed the server (`JavaScript heap out of memory`, default 4 GB
heap) ~17 min after the dashboard loops started. Each unique `/dashboard?lt=…` render is kept in the page cache
(up to 200 entries) and one entry is ~10–13 MB (RSS went +1.35 GB over 100 fresh loads), so the load test's cache
bypass fills ~2.5–4 GB. The measured run used `NODE_OPTIONS=--max-old-space-size=8192`.
## Results (2026-12-07, 14.9M events): saves while the receipts and field usage rebuilds run together
Three save loops from step 7 throughout (~5 lakh events a day of new check-outs, plus note edits of handovers 1–60
days old), the two rebuilds forced at once with step 8. Windows of 5–35 minutes while both rebuilds ran; save times
in ms; **no save failed** in any run. Receipts: 1.84M batches, 2.8M receipt rows; field usage: 14.9M events.

Events in copy order (as multiplied):

| Run | New: median / p95 / max | Edit: median / p95 / max | Rebuild pieces holding saves |
|---|---|---|---|
| Idle (no rebuild, 5 min) | 66 / 344 / 12,626 | 105 / 803 / 33,321 | — |
| Before: 5,000-batch receipts pieces, one-day field usage pieces (10 min) | **9,030 / 18,254 / 24,243** | 5,042 / 12,683 / 15,416 | receipts 3–18 s each, field usage 0.2–15 s |
| Pieces sized to ~0.2 s of work (10 min) | 1,235 / 2,741 / 9,109 | 838 / 2,978 / 12,787 | waits for the lock included: median 0.65 s |
| …and waiting for saves in flight before asking for the lock (5 min) | **321 / 925 / 7,460** | 373 / 1,961 / 20,620 | |
| Same, pieces sized to ~0.5 s instead (5 min) | 896 / 2,802 / 9,108 | 720 / 2,794 / 9,507 | |

Events clustered in time order (`cluster`, step 2), closer to real data; the field usage side copies exist in all
three runs, so saves write both copies as they do during a rebuild:

| Run | New: median / p95 / max | Edit: median / p95 / max | Saves > 3 s (new / edit) |
|---|---|---|---|
| Idle (no rebuild, 10 min) | 266 / 911 / 12,971 | 372 / 3,294 / 23,103 | 0.4% / 6.2% |
| Before (old pieces, 10 min) | **3,583 / 11,244 / 20,150** | 2,414 / 9,846 / 97,276 | 65% / 36% |
| After (35 min) | **546 / 2,562 / 29,051** | 650 / 4,074 / 30,368 | 4.0% / 8.2% |
| After, with each piece's work logged (5 min) | 463 / 2,715 / 16,420 | 568 / 4,604 / 19,771 | |

- **Before, saves stacked up behind the pieces**: a receipts piece of 5,000 batches held saves 3–18 s (2–13 s
  clustered), a field usage day 0.2–15 s, and the two rebuilds' pieces came back to back, so a new check-out waited
  ~4–9 s (median) and up to ~24 s. The save rate fell to about a third (~180 saves per 10 min instead of ~550).
- **After**: pieces are sized by time (receipts: batches, field usage: an occurred_at range of events, which can be
  part of a day; each aims for ~0.2 s of work, at most doubling or halving per piece). With work logged, pieces held
  saves median 0.19 s, p95 0.59 s, max 1.7 s. Before asking for the lock a piece waits for the saves already writing
  (polling `pg_locks`, as the totals repair does) and then asks with short bounded waits, so new saves don't queue
  behind it while it waits for a slow save: the pieces' waits (median ~1 s, up to ~25 s) no longer add to the saves'.
- **What is left is mostly not the rebuilds.** Saves over a few seconds happen while idle too: note edits of big past
  handovers (250–320 events) take 10–30 s and the saves that touch the same rows or items wait for them. Median and
  p95 are still ~2x idle (the rebuilds' disk reads, and each piece briefly holding saves).
  These runs predate the change in the section above (note edits no longer redo field usage), so the slow edits
  and the saves queued behind them should now be mostly gone in every row, rebuild or not.
- Sizing pieces to ~0.5 s instead made saves ~2–3x slower and the rebuild only ~1.5x faster.
- **The rebuilds take longer under saves**: alone (copy order) receipts took 23 min and field usage 13 min + 7 min
  for the spans. With the save loops, ~3% of receipts and ~5–8% of field usage events per 5 min (clustered): ~1.5–2.5
  hours, as most of each piece's time is spent waiting for saves in flight. Meanwhile a forced rebuild keeps pages on
  the existing rows; only after events were changed behind the app's back do the receipts page (raw events) and older
  field usage ranges stay slow that long.
- The last step of the receipts rebuild (receipt filter counts made to match the receipt rows) held saves ~5 s at this
  size; it now reads the differences without holding saves (~4 s) and writes only the differing groups. Measured
  with three save loops and 3 groups off + 2 groups with no receipts: the two held writes took 7 ms and 4 ms, and the
  counts matched the receipt rows afterwards.

## Results (2026-12-07, 14.9M events): receipts + field usage rebuilds, all rebuilds on the shared hold helper
Re-run of the section above now that event totals, receipts and field usage all hold saves through one helper
(`hold-saves.ts`: wait for saves in flight via `pg_locks`, then bounded lock tries). Setup: steps 1–2 (multiply ~8 min,
then `cluster`, 14.93M events), summaries left as copied (the two forced rebuilds start from scratch anyway); three
save loops from step 7, then step 8 started 5 min later and stopped after 30 min. Holds were recorded with the watcher
from `scripts/save-waits.ts` (its own connection, `pg_locks` every ~25 ms; a hold's start is the holder's
`xact_start`, so it includes the bounded lock try). Receipts finished in 21.8 min (1,954 pieces, then the groups
recount); field usage pieces finished in 24 min (2,355 pieces) and swapped in; the spans fill was still running when
the run stopped. The spans fill takes no share hold (only its own items' locks), so it is outside what the shared hold
helper changes; its row is shown for completeness, not as a full spans-fill measurement. **No save failed.**

Save times in ms (saves overlapping each window):

| Window | Saves/s | New: median / p95 / p99 / max | Edit: median / p95 / p99 / max | Saves > 1 s |
|---|---|---|---|---|
| Idle, no rebuild (4.5 min) | 8.8 | 62 / 444 / 914 / 14,303 | 18 / 59 / 233 / 489 | 0.4% |
| Both rebuilds' pieces (21.5 min) | 4.5 | **418 / 1,366 / 2,370 / 7,823** | **168 / 651 / 1,412 / 10,876** | 6.2% |
| Receipts groups recount (10 s) | 3.1 | 1,105 / 3,349 / — / 3,349 | 184 / 738 / — / 738 | 8 of 31 |
| Field usage pieces alone (2.5 min) | 5.1 | 393 / 1,256 / 1,693 / 2,227 | 123 / 599 / 965 / 1,627 | 4.4% |
| Field usage spans fill (5.6 min, no share holds) | 4.4 | 455 / 1,680 / 3,781 / 23,579 | 75 / 486 / 1,141 / 1,932 | 9.5% |

Holds while both rebuilds' pieces ran (watcher): receipts 1,952, median 222 ms, p95 585 ms, p99 1.2 s, **longest
10.4 s**; field usage 2,065, median 233 ms, p95 629 ms, p99 1.2 s, longest 11.0 s. Work logged by step 8 (time
holding saves): receipts pieces median 197 ms, p95 456 ms, 12 over 1 s (max 10,401 ms); field usage median 209 ms,
p95 535 ms, 20 over 1 s (max 2,077 ms).

**Max save is over 1 s.** Where the slow saves came from:
- **The longest (8.9–10.9 s, all note edits) sat behind single receipts pieces that read the disk**: 9.0 s at 11:05:39
  and 10.4 s at 11:22:44, plus 7.7 s and 5.6 s pieces. The watcher saw them in `DataFileRead` ~70% of samples (217 of
  312, 289 of 383), the rest running; no WAL waits to speak of. The pieces were ordinary sizes (65–2,083 batches; the
  10.4 s one had 65), so the time-based sizing wasn't the cause: the piece's events were not in cache. Replaying the
  same batch ranges afterwards without saves: 2.1–4.2 s cold (~2,500 page reads for ~2,000 batches, any range of the
  table), 0.1–0.3 s warm. With two rebuilds and the saves reading the disk at once, a cold piece takes 2–3x longer
  still. Batch ids are random, so a piece's events are scattered pages; in real data (one id space over the whole
  table, not 42 copies) pieces would be cold more often than here.
- The 11 s field usage "holds" next to them are not field usage work: their transaction began 8–11 s earlier but the
  watcher saw it granted for only ~0.2–0.5 s. Its last (unlimited) lock try queued behind saves that were themselves
  queued behind the receipts piece (SHARE doesn't conflict with SHARE, but waits behind a queued save). 30 of the 69
  holds over 1 s look like this.
- **Most saves over 1 s (236 of 403) overlapped only holds under 1 s**: the two rebuilds' ~0.2–0.6 s holds come
  back to back (each piece waits for saves in flight, then the other rebuild's piece takes its turn), so a save can
  wait for two or three in a row. 138 overlapped a hold over 1 s; 29 overlapped none (disk stalls, as in the idle
  window's 12–14 s check-outs and the 23.6 s one during the spans fill, which takes no share hold).
- Wait events across all holds over 1 s: `DataFileRead` 1,567 samples, running 690, `WALWrite` 216, `WALSync` 137,
  `DataFileWrite` 109, `DataFileExtend` 38, `WALInit*` 53. At this size the long holds wait on **reading** data, not
  on WAL writes as on the test-sized data.

Compared with the "After (35 min)" row of the section above (same three loops, clustered events): new check-outs
546 → 418 ms median, p95 2,562 → 1,366 ms, max 29.1 → 7.8 s; edits 650 → 168 ms median, p95 4,074 → 651 ms, max
30.4 → 10.9 s (edits also no longer redo field usage). The test-sized "max ~0.45–0.6 s" does not carry over to 15M
events: medians stay well under a second, but a cold receipts piece still holds saves for 5–10 s a few times per
rebuild.
## Results (2026-12-07, 14.9M events): small check-outs of the items a big handover is saving
Since the fix for wrong totals when an item's type changes during saving, event saves take their items' per-item
locks before counting their events (before: only later, for field usage). This run checked how much longer small
saves of the same items wait. Setup: the scratch copy multiplied as above (~6 min), summaries left in their copied
"ready" state (saves do the same upkeep work; the totals are simply not compared). Three loops on one shared pool of
300 items: one `MODE=big` loop (check-out of 200 picks = ~145 items, then that handover given to another FO) and two
`MODE=small` loops. Three versions of the save code, run in the order old, locked-first, narrowed, narrowed,
locked-first, old (5 min each, a fresh item pool per run, so a slow drift cancels out):
- **old**: before the type-change fix (items locked in the field usage step, after the insert);
- **locked-first**: with the fix (items locked before anything else in every event save);
- **narrowed**: the fix, but new events lock their items right after their insert (edits still lock first).

Small check-outs, median ms by what the big loop was doing when the small save started (count in brackets):

| Run | During a big check-out | During a big FO edit | Small saves in 5 min | Big FO edit median |
|---|---|---|---|---|
| old (1st) | 1,240 (25) | 43,783 (8) | 37 | 46 s |
| locked-first (2nd) | 8,488 (8) | 47,286 (12) | 24 | 47 s |
| narrowed (3rd) | 643 (34) | 44,581 (6) | 45 | 54 s |
| narrowed (4th) | 641 (36) | 29,390 (14) | 56 | 34 s |
| locked-first (5th) | 2,525 (8) | 47,762 (13) | 25 | 48 s |
| old (6th) | 574 (36) | 40,792 (16) | 57 | 42 s |

An earlier pair of 6-minute rounds (old, locked-first, old, locked-first, same item pool throughout) gave the same
picture: during a big check-out small saves took 419 / 415 ms (old) vs 3,592 / 5,064 ms (locked-first). No save
failed in any run.

Statement timing of one big check-out (145 items, cold): the events insert takes 2–7 s at 15M events (7 indexes,
random page reads), then field usage ~5–14 s. With the items locked first, the insert ran inside the lock, so a
small check-out of any of those items waited for it too. Narrowed, the insert ran before the lock (5.6 s outside,
8.8 s held).

What this shows:
- **Locking first made small saves wait noticeably longer during big check-outs** (median ~0.4–1.2 s → ~2.5–8.5 s)
  and roughly halved how many small saves got through. **Narrowed, they are back at the old level** (~0.64 s,
  45–56 saves per run). New events are first counted at the very end of the save and nothing before their insert
  reads them, so locking after the insert keeps the type-change fix (the DB tests' type-change-during-saves checks
  pass). Edits still lock first: they read their old totals before writing, and the extra time locked is only
  ~0.2 s (the reads before the write plus the update), small next to the edit itself.
- **During a big FO edit, small saves of the same items wait 30–50 s in every version.** That is not this change: an
  edit that moves events between people recomputes the newest-event summaries of its items from all their events
  (a 47–81 s statement for 145 items at 15M events), holding the items' locks the whole time.
- With no big saves running (3-minute runs of the two small loops alone), small check-outs took ~40 ms median with
  old and locked-first code alike.

## Results (2026-12-08, 14.9M events): big FO edits without re-reading their items' histories
The FO edit's newest-event upkeep (item summaries) used to re-read every event of its ~145 items (47–81 s at this
size, holding their item locks). It now works step by step: a kept row that is not one of the edited events stays
unless the new version beats it; a kept row that is one of them is looked up again newest-first with limit 1 on the
item's index (usually the edited event itself); per person, a count of the item's events involving them
(`item_person_latest.n`) says whether any is left, so a person taken off a handover is dropped without a search.
The rig leaderboard still replays its rigs (only the rigs: the other items' events are no longer read for it).
Setup: the dev copy multiplied ×42 and clustered (~10 min), item summaries rebuilt (395 s, so the counts are right
for the copies); one `MODE=big` and two `MODE=small` loops on one shared pool of 300 items for 5 min, as above.

| | During a big check-out | During a big FO edit | Small saves in 5 min | Big FO edit median (count) |
|---|---|---|---|---|
| before (6 runs above) | 574–8,488 ms | 29,390–47,762 ms | 24–57 | 34–54 s (~5–10) |
| step by step | 441 ms (335) | 885 ms (253), max 8.4 s | 713 | 1.0 s (135), 0.77–8.3 s |

Statement timing of one big FO edit (145 random items, cold): 6.5 s, of which 5.6 s is the rig leaderboard
replay reading its rigs' whole histories cold; the newest-event upkeep took ~0.3 s in all. The same edit back
warm: 0.8 s. Only the first, cold edits of a run took 3–8 s; the rest ~0.8–1.5 s. No save failed.

## Results (2026-12-08, 14.9M events): small check-outs during a big handover's save (step 9) — REGRESSION
Step 9's script, 10 rounds per run. Small check-outs are of 1–3 items of the big handover itself, two loops. Times in
ms. "Held" = from the big save's per-item locks to its commit; a small check-out that starts then waits for the rest
of it. Scratch copy multiplied ×42 (~6 min).

With the kept tables left as copied from dev (`fo_checkouts` 11k rows, `fo_use_days` 11k: field usage made cheap):

| Run | Quiet small: median / max | Small, started in insert: median / max | Small, started in held: median / p90 / max | Big held: median / max |
|---|---|---|---|---|
| 300 items, copy order | 149 / 2,317 | 49 / 295 | **1,437** / 6,898 / 6,914 | 1,437 / 6,908 |
| 300 items, copy order (busy shared server) | 597 / 18,078 | 284 / 36,564 | **2,054** / 5,242 / 5,242 | 2,524 / 35,735 |
| 150 items, copy order | 32 / 159 | 44 / 222 | 468 / 564 / 572 | 504 / 599 |
| 300 items, `cluster`ed | 280 / 1,893 | 47 / 9,536 | **2,132** / 28,055 / 28,061 | 2,229 / 28,029 |

With every kept table rebuilt at full size first (event totals 17 min; item summaries, field usage and receipts
side by side: item summaries 78 min, field usage 94 min incl. spans 22 min; receipts stopped at ~250k of 2.8M rows
to free the machine), `fo_checkouts` 2.2M rows, `fo_use_days` 2.2M, `fo_use_spans` 6.2M, clustered:

| Run | Quiet small: median / max | Small, started in insert: median / max | Small, started in held: median / p90 / max | Big held: median / max |
|---|---|---|---|---|
| 300 items (first after the rebuild, cold) | 1,339 / 7,685 | 288 / 29,833 | **13,536** / 29,281 / 29,281 | 11,238 / 29,598 |
| 150 items | 92 / 564 | 191 / 4,284 | **3,893** / 5,022 / 5,082 | 3,913 / 5,089 |
| 300 items | 73 / 285 | 194 / 26,329 | **10,611** / 73,489 / 73,590 | 10,593 / 72,948 |

No save failed. The script exits 1 (`REGRESSION`) on every full-size run.

What this shows:
- **The insert no longer makes small check-outs wait** (median ~50–290 ms when they start during it; the slow
  maxima are the first saves of a round or shared-disk stalls, also seen in the quiet rows). The lock-after-insert
  change holds at full scale.
- **The held part does: a small check-out of an item in a big handover waits for the big save's field usage step.**
  ~0.5 s for 150 items and ~1.4–2 s for 300 with tiny field usage tables; **~4 s for 150 and ~8–13 s for 300 items
  (worst 73 s) with field usage at its real size.** The earlier "~0.6 s" (2026-12-07) was measured with the field usage
  tables as copied from dev, like the first table, and with only about half the small saves touching the big
  handover's items.
- Where the held time goes (statement timing, full size): the field usage recompute's insert into `fo_checkouts`
  (`COMPUTE_SQL` in `refreshFo`) takes 60–90% of it (4–18 s for 300 items), then the delete of the open check-outs
  (~1–3 s), the zero-use day rows delete (~1–1.7 s) and the day sums (~1–2 s). `explain analyze` of the compute's
  event selection for 300 items with an open check-out each: the condition `occurred_at >= lo or event_id = any(…)`
  cannot use the `(item_id, occurred_at)` range, so it reads **every** check-out event of each item through the
  partial check-out index (~565 per item at this scale; 156k page reads, 4.9 s) to keep 1 per item. The
  `delete from fo_use_days where item_id = any($1) and uses = 0` likewise reads all day rows of the items (187k rows,
  43k pages, 0.4 s) to find none. Both grow with each item's history, not with the size of the save.
## Results (2026-12-08, 14.9M events): small check-outs while a receipt edit adds rows to a big handover
Mixed event upserts (edit the stored rows of a handover and add new ones in one save) now insert their new rows before
taking any item lock, then lock every item in one sorted call, count the edited rows' old values, update the stored
rows and do the rest of the save (field usage, item summaries, receipts, totals). This run measured how long small
check-outs of the same items wait meanwhile. Setup: steps 1–2 (multiply ~4 min, indexes ~3 min, `cluster` ~5 min;
14.93M events, 3,956 items), summaries left as copied. One `MODE=big-mixed` loop (a check-out of 200 picks ≈ 195
items, then a mixed upsert of its ~195 stored rows with `recorded_by` changed plus 150 new check-out rows of other
items: ~345 events) and two `MODE=small` loops, `ITEMS`=all items, `FOLLOW` set so the small check-outs (1–5 items)
take items of the big save running at that moment. 5-minute runs alternating the new code and the code before this
change (`ae47cc2`: mixed upserts lock all items first, then insert), a fresh item pick per run. No save failed.
**The kept tables were left as copied from dev** (`fo_checkouts` / `fo_use_days` ~11k rows), so field usage, the
part that holds the item locks, is ~5–10x cheaper here than at real size: the waits below are a lower bound. Step 9's
results above (full-size tables) show what a big save's field usage step really costs; this run isolates the insert
placement, which does not depend on those tables.

Small check-outs (ms, median / p90 / max, count) by what the big loop was doing when they started:

| Run | During the mixed upsert | During the big check-out | No big save running | Mixed upsert: total / insert (median) |
|---|---|---|---|---|
| new | 567 / 906 / 24,144 (225) | 599 / 1,148 (316) | 41 (98) | 757 / 11 |
| old | 829 / 1,183 / 2,027 (243) | 731 / 1,168 (287) | 42 (135) | 907 / 37 |
| new | 755 / 1,180 / 41,833 (144) | 812 / 2,199 (191) | 50 (83) | 910 / 12 |
| old | 882 / 1,344 / 2,547 (205) | 876 / 1,465 (259) | 45 (120) | 992 / 28 |
| new, `MIXED_EDIT=note` | 494 / 1,075 / 19,239 (196) | 894 / 2,133 (157) | 51 (65) | 975 / 15 |
| old, `MIXED_EDIT=note` | 717 / 1,157 / 2,207 (281) | 1,011 / 1,709 (244) | 46 (96) | 1,081 / 35 |
| old | 997 / 1,339 / 18,009 (101) | 1,037 / 2,513 (178) | 66 (51) | 1,073 / 32 |
| new | 899 / 1,356 / 51,847 (129) | 1,108 / 2,828 (165) | 102 (71) | 1,141 / 22 |
| new | 995 / 1,479 / 2,301 (195) | 1,121 / 1,757 (244) | 51 (78) | 1,188 / 17 (locks held 1,123) |
| old | 1,135 / 1,676 / 7,654 (126) | 1,197 / 2,353 (208) | 51 (79) | 1,226 / 41 (locks held 1,187) |
| new | 1,094 / 1,531 / 19,753 (149) | 1,214 / 2,103 (150) | 59 (73) | 1,302 / 22 (locks held 1,226) |
| old | 1,311 / 1,959 / 7,732 (116) | 1,281 / 2,594 (209) | 68 (69) | 1,353 / 110 (locks held 1,318) |

Small loops alone (no big saves): 49 / 228 / 5,212 ms (990 saves) before the runs, 50 / 89 / 962 ms (1,141) after.
In the old code "locks held" includes the insert. Everything got slower over the hour in both versions (today's field
usage day rows and summary rows of the same ~4,000 items rewritten thousands of times), so compare neighbouring runs.

Statement timing of a warm mixed upsert (300 events, 150 stored + 150 new, no other load), after taking the item locks:
field usage recompute of the items' check-outs 0.38–0.49 s, their day rows 0.23–0.53 s, everything else (counting the
old values, updating the stored rows, item summaries, receipts, totals) ~0.1–0.2 s; the insert of the new rows
before the locks 0.03–0.19 s. Cold (first save of fresh items): 37 s, of which the insert 2.8 s (outside the locks),
field usage 21 s and the per-person item summary update 11.5 s.

What this shows:
- **The insert is out of the locked part, but it was never the big part once warm.** New code: median small
  check-out during a mixed upsert ~100–260 ms lower than in the neighbouring old run in all six pairs (the insert
  of the new rows, 10–40 ms warm, plus the rows it no longer makes small saves queue behind). Cold inserts of
  1.4–2.7 s (first saves, disk stalls) now run with no item locks; in the old code a 2.1 s one ran inside them.
- **Check-outs of the same items still wait for the locked step: ~0.5–1.1 s median, p90 0.9–1.5 s.** That is the
  mixed upsert's work under the item locks (~0.75–1.2 s at this scale), mostly the field usage refresh for its ~345
  events. Small check-outs wait the same during a big check-out of ~195 items (append), which does the same refresh.
  So even with field usage made cheap, "well under a second" holds for the median early on, not for p90 or as the
  day's rows build up; with real-size field usage tables the wait is several seconds (step 9 results above). The
  field usage refresh of a big save is what keeps small saves of its items waiting, not the insert or the edit
  counting.
- Check-outs of items no big save touches stay at ~40–100 ms median throughout.
- The 18–80 s maxes (both versions; the small loops' other saves stall at the same moments) are disk stalls: a
  `pg_stat_activity` sampler saw the field usage statements of the big saves in `DataFileRead` for their whole length,
  the same ~10-minute bursts as in the runs above, not lock waits on the code under test.

## Results (2026-12-10, 14.9M events): saves through a long busy stretch on the same items (step 7, 1 h 50 min)
Does saving keep getting slower as the same items are moved again and again (seen over the hour of the 2026-12-08 run
above), and is it dead rows piling up? Setup: steps 1–2 (multiply + indexes ~16 min, `cluster` ~5 min; 14.93M events,
3,954 items), kept tables as copied from dev (field usage tables empty, so they hold only the run's own rows). One
`MODE=big-mixed` loop and two `MODE=small` loops, `ITEMS`=all, `FOLLOW` set (as on 2026-12-08), plus the table sampler
every 60 s, 04:59–06:51 UTC. The loops added ~5.5 lakh check-outs in 1 h 50 min (about 26 lakh/day, ~5x the target,
all on ~4,000 items): by the end each item had ~86 day rows and ~140 check-out rows for today. No save failed.

Median ms per 10 minutes (mixed upsert ≈ 345 events; `held` = under the item locks; small = 1–5 items of the big save
running, so mostly waiting for its locks: their own statements took ~20 ms throughout):

| min | mixed upsert / held | big check-out | small | spans | foGone | foCompute | foZero | summaries | other |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 928 / 881 | 699 | 541 | 314 | 19 | 355 | 6 | 49 | 90 |
| 20 | 1,776 / 1,716 | 888 | 816 | 922 | 78 | 412 | 16 | 70 | 201 |
| 40 | 2,112 / 2,066 | 1,075 | 930 | 1,123 | 128 | 434 | 20 | 77 | 229 |
| 60 | 2,338 / 2,257 | 1,179 | 1,032 | 1,195 | 169 | 478 | 24 | 85 | 249 |
| 80 | 2,528 / 2,464 | 1,354 | 1,247 | 1,221 | 205 | 534 | 29 | 103 | 272 |
| 100 | 2,626 / 2,534 | 1,610 | 1,346 | 1,259 | 245 | 557 | 31 | 109 | 281 |
| 110 | 2,658 / 2,557 | 1,470 | 1,212 | 1,290 | 254 | 577 | 32 | 116 | 275 |

Receipts and totals stayed at 3–8 ms. The slowdown did not level off: fast for the first 30 min, then slower
(~+50–100 ms per 10 min), because the loops themselves slowed down (fewer new rows per minute).

Tables (sampler): dead rows did **not** pile up. Autovacuum ran on `fo_use_days` 33 times, on `fo_use_spans` 99 times
(31,632 rows rewritten all the time), on `fo_checkouts` 24 times; dead rows stayed at 1–20% of live
(`fo_use_days` 2k–66k dead against 0.1–0.34M live). The indexes did grow faster than the tables (no HOT updates on the
field usage tables): `fo_use_days` 59 MB heap / 219 MB indexes at the end.

Control: `vacuum` + `reindex table concurrently` of `fo_use_days`, `fo_use_spans` and `fo_checkouts` at 59 min
(indexes 163 → 89 MB and 28 → 7 MB) and again at 106 min. Save times did not drop after either (spans 1,239 ms
before, 1,195 / 1,131 ms in the next minutes), and `load-test-spans.mts` (300 items) took the same before and after
(~0.5–0.65 s). **The slowdown is not dead rows or bloat.**

The cause is work that grows with each item's history (rows per item), in two places:
- **Spans upkeep** (`refreshSpans` → `writeSpans` in `fo-spans.ts`), the biggest part: on every save it rereads every
  day row of each item from the start of the current 128-day span block (`rlo`: today's block started 2026-10-10) and
  adds each up into all 8 span levels. Its cost is linear in those rows (`load-test-spans.mts`, quiet database, warm):

  | day rows per item in the block | 300 items | 3–5 items |
  |---|---|---|
  | ~89 (this run's today only) | 0.54 s | — |
  | ~395 (`PAST=5`) | 1.8–2.1 s | — |
  | ~1,120 (`PAST=17`) | 4.0–4.5 s | 49–106 ms |
  | ~2,220 (`PAST=35`) | 8.5–8.9 s | 61–72 ms |

  So it grows through every day **and** through the whole 128-day block, and drops back when a new block starts. At
  5 lakh events a day (~2M check-out day rows per 30 days; ~17 per item per day if spread over ~4,000 items), an item
  has ~2,100 day rows in its block by the block's end: a 300-item save would hold its items ~9 s for spans alone, and
  small check-outs of those items wait as long. This run only reached ~90 rows per item because the field usage tables
  started empty.
- **The changed check-outs' delete and recompute** (`refreshFo`: `foGone` 19 → 254 ms, `foCompute` 355 → 577 ms): their
  conditions `occurred_at >= lo or next_at is null or next_at >= lo` and `occurred_at >= lo or event_id = any(…)` read
  every `fo_checkouts` row / every check-out event of each item (the OR stops the index range), so they grow with each
  item's whole history and never drop back.

Proposed fixes (not made here):
- Spans: update the spans containing a changed day by its difference instead of rebuilding them from the block's rows:
  uses, secs, open_n and open_s are sums (add the same deltas `DAYS_CTE` adds to the day rows); `pairs` and `gaps` change
  only for the (item, FO) pairs of the changed day rows, so look those pairs up on `fo_use_days_pair_idx` (first use in
  the span, previous use before it) instead of reading every row. Cost then follows the save, not the history.
- `refreshFo`: split each OR into index-friendly parts (`occurred_at >= lo` on the item's range, plus the one open
  check-out and the rows with `next_at >= lo` from their own small lookups) so only the rows from the changed time on
  are read.

### Spans upkeep by difference (2026-12-10, follow-up of the run above)
`refreshSpans` no longer rereads the block's day rows. `refreshFo` passes it the day rows that really changed (the
recomputed check-outs compared with the ones they replaced), and the spans move by those differences only: sums by
each changed day's rows minus its level-0 span, `pairs` / `gaps` only for FOs that started or stopped using the item
on a changed day (looked up on `fo_use_days_pair_idx`, before and after), `prev_d` only for those FOs' rows on the
changed days and their next use. `load-test-spans.mts` now makes each save add today's rows of two FOs per item (one
that used it every day of the block, one new) and passes those changes. Measured on a scratch copy of dev (300 items,
`analyze` after the made-up rows; old code from git in the same database, same runs):

| day rows per item in the block | old spans step | new spans step (1st save / 2nd) | new prevD |
|---|---|---|---|
| ~305 (`PAST=5`) | 1.6–2.8 s | 0.42–0.94 s / 0.14–0.19 s | 20–45 ms |
| ~2,135 (`PAST=35`) | 16.5–17.3 s | 0.64–0.96 s / 0.15–0.47 s | 20–60 ms |

Flat as the history grows; the first save is higher because it inserts the span rows (none yet for "today" in the
scratch copy) and reads cold pages. Field usage numbers: the DB tests compare prev_d and every span with a full
rebuild after each save, including a new randomized run over ~1.5 years of days (across 128-day blocks and the
366-day gap limit). `refreshFo`'s own OR conditions (`foGone` / `foCompute`) are fixed below.

Guarded by `scripts/test-spans-cost.mts` (in `run-db-tests.mts`, ~10 s): 40 items with ~380 vs ~3,800 day rows each in
a full 128-day block (rolled back), two saves each, counting the pages `refreshSpans` reads
(`pg_stat_get_xact_blocks_fetched`, so machine load does not matter). It fails when the large history reads more than
2.5x the pages of the small one. Measured 2026-12-10: the difference-based upkeep reads 1.3–1.4x (~11k → ~15k pages);
the old reread of the block (code before this change, swapped in temporarily) read 9–60x and failed.
Back-dated changes are covered too (2026-12-10): after the two saves, an edit of an old handover on a day in the middle
of the block (two FOs that used each item every day lose that day, a new FO gains it) and a delete (one FO loses
another mid-block day), which go through the FO-stopped / next-use / "before" picture parts of the upkeep. Measured:
edit ~18.8k → ~30.1k pages (1.60x), delete ~12.8k → ~20.7k (1.62x); with the old reread swapped in, 8.6x and 8.5x
(~106k → ~905k and ~83k → ~710k pages), failing. The test also checks the kept rows equal a fresh rebuild afterwards.

## Results (2026-12-10): field usage refresh no longer reads each item's whole check-out history
The `refreshFo` fix proposed above. The delete of the changed check-outs (`foGone`) now picks its rows in two
index-friendly parts: the item's check-outs from the changed time `lo` on (a range of `fo_checkouts_item_time_idx`), and
the item's last check-out before `lo` (newest-first, limit 1) when its next movement is at or after `lo` or it is still
open. That one row covers both "next_at >= lo" and "the open one": an earlier check-out's next movement is at the latest
the later check-out, which is before `lo` and unchanged. The rows are then deleted by event id (primary key). The
recompute (`foCompute`) reads the item's check-out events from `lo` on (`events_fo_checkout_idx`) and the one row taken
away from before `lo` by its event id, as two parts of a `union all`, instead of `occurred_at >= lo or event_id = any(…)`.

`scripts/load-test-fo-refresh.mts` (own scratch database; 300 items, one check-out per item 15 min before its newest
event, so the before-`lo` row is recomputed too). Shared pages read (hit + read) / ms, warm:

| events per item | old foGone | new foGone | old foCompute | new foCompute |
|---|---|---|---|---|
| ~200 | 9,109 / 19 | ~12–18k / 16–20 | 58,302 / 53 | ~30k / 34–43 |
| ~1,200 | 12,479 / 52 | ~18k / 24 | 212,700 / 152 | ~33k / 35 |
| ~3,000 | 18,545 / 192 | ~13–18k / 22–24 | 486,370 / 343 | ~32–34k / 38–44 |

The new numbers stay the same whatever the history (~20–30 pages per changed row: index descents, the next-movement
lookup, the day-row upserts); the old ones grew with it. The resulting `fo_checkouts` (event, times, next movement,
FO) and `fo_use_days` rows were identical between old and new in all five cases tried (save after / before the newest
event, check-in / check-out, item open / closed). The 2-hour 15M-event run was not repeated for this change; the table
above measures the same thing (cost per save against history size) directly. Together with the spans upkeep by
difference (above), neither field usage step of a save grows with the item's history any more.

## Results (2026-12-10, 14.9M events): the daily field usage spans check (`checkSpans`)
Does the daily check of every item's spans stay quick, and does it slow pages or saves? Setup: steps 1–2 (multiply
+ indexes ~5 min, `cluster` ~4 min; 14.93M events), field usage rebuilt from scratch (27 min incl. spans: 2.2M
check-outs, 2.18M day rows ≈ 570 per item, 6.2M spans), then `load-test-spans.mts N=0 PAST=25 KEEP=1` (6.0M made-up
day rows, 28 min) for **~2,060 day rows per item** in all (8.2M; `fo_use_days` 4.1 GB with indexes, `fo_use_spans`
6.6M rows / 1.9 GB) — about what a whole 128-day block at 5 lakh/day gives. 3,984 items checked; none differed.

Standalone (`load-test-spans-check.mts COLD=1`, no other load), pieces as they were (first piece 50 items, then
sized to ~200 ms, at least 5 items):

| Day rows per item | Whole check | Pieces | Piece median / p90 / p99 / max | Over 0.3 s / 1 s | Items per piece |
|---|---|---|---|---|---|
| ~570 (as rebuilt) | 128 s | 265 | 199 / 298 / 870 / **9,161** ms | 25 / 2 | 13 median |
| ~2,060 | 303 s | 607 | 206 / 330 / 1,011 / **9,246** ms | 85 / 7 | 6 median |

- The first piece (50 items, cold) took ~9 s both times: 3.4 s finding the next item ids and 5.7–8.5 s comparing.
  Later pieces at the 5-item floor still took 0.3–1.6 s when their items were cold.
- The cost is page reads, not rows: each item's day rows lie spread over the table (written day by day among all
  items), so a cold item reads ~1,500–2,000 pages (1.4M pages read over the whole check at ~2,060 rows per item).
  Time-based sizing can't foresee which piece is cold, so it overshoots at any target.

Changed: the first piece is 2 items, pieces may shrink to 1 item, and they aim at 150 ms (still with an equal pause
after each). Then the check ran **inside the server** (production build, started 15 min after the server via a
build-only setting) with two `/dashboard` loops and two save loops (step 7, default mode, ~5.8 saves/s), at ~2,060
day rows per item. Windows: idle = minutes 3–15 before the check; after = 6 min after it. No page load or save failed.

| Run | Whole check | Pieces | Piece median / p90 / p99 / max | Over 0.3 s / 1 s |
|---|---|---|---|---|
| 2 items first, ≥1 item, 200 ms target | 638 s | 1,320 | 201 / 413 / 698 / 9,967 ms | 311 (24%) / 5 |
| 2 items first, ≥1 item, **150 ms target** (kept) | 780 s | 2,123 | 148 / 313 / 598 / 6,583 ms | 242 (11%) / 6 |

| Run | Window | Dashboard median / p90 / max | New check-out median / p90 / p99 | Note edit median / p90 / p99 |
|---|---|---|---|---|
| 200 ms | idle (11.4 min) | 0.326 / 0.413 / 4.4 s | 73 / 208 / 686 ms | 18 / 91 / 392 ms |
| 200 ms | during the check | 0.353 / 0.472 / 9.5 s | 99 / 254 / 659 ms | 21 / 113 / 403 ms |
| 200 ms | after (6 min) | 0.342 / 0.435 / 7.8 s | 92 / 298 / 1,625 ms | 21 / 127 / 520 ms |
| 150 ms | idle (11.5 min) | 0.336 / 0.424 / 7.5 s | 84 / 218 / 817 ms | 18 / 95 / 401 ms |
| 150 ms | during the check | 0.374 / 0.510 / 6.0 s | 114 / 273 / 865 ms | 22 / 115 / 388 ms |
| 150 ms | after (6 min) | 0.351 / 0.459 / 6.8 s | 76 / 232 / 1,674 ms | 18 / 106 / 665 ms |

What this shows:
- **The check never makes saves wait**: it locks nothing unless an item differs, and none did. Saves are ~25–30 ms
  slower at the median while it runs (the check's disk reads; the "after" window is about as far above idle in
  one run), with p99 and max no worse than idle.
- **Pages slow by ~0.03–0.04 s (8–11%) at the median** for the 11–13 minutes the check runs, once a day.
- **Pieces over 1 s are stalls, not piece size**: saves and pages stall for 5–12 s about every 10 minutes in every
  window (idle and after too: new check-outs then spend 7–9 s in the zero-use day rows delete, `foZero`), and the
  check's 1–10 s pieces fall in those moments (both runs' longest pieces, 9.97 s and 6.58 s, sit inside one). Only
  one stall (12:03:4x, 1.7 s and 2.9 s pieces) fell outside that 10-minute rhythm.
- With 150 ms the share of pieces over 0.3 s halved (24% → 11%), p90 is ~0.31 s; the whole check takes ~13 min
  instead of ~11, which doesn't matter once a day. Pages and saves were the same with either target.
- The whole check costs ~2x more in the server than standalone (it pauses as long as each piece took, and pieces
  run slower beside the loops).
