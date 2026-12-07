---
name: Events table at 5 lakh rows/day
description: Why the inventory app never reads events whole and counts from running totals; how to check numbers did not change
---
The user confirmed (2026-12-04) the app must handle ~5 lakh events per day, and chose app-maintained hourly totals ("daily totals") over index tuning for movement counts.
**Why:** holding the history in memory hung the 2 GB production VM; at 15M rows a raw GROUP BY is a 9 GB scan (8–48 s per count) that also evicts the cache and slows unrelated index lookups.
**How to apply:**
- Totals only compress ~7x (about one row per handover batch); summaries keyed by batch or person won't shrink much further.
- To prove a change kept the numbers, diff page text between the pre-change code (git archive into /tmp; git worktree is blocked) and the new code with the same signed-in cookie; restart both servers first, the dashboard page cache serves results up to 10 min old.
- Receipts page (one receipt per batch) uses the same pattern: app-kept rows per batch+type, a per-filter-combo count table, and a narrow lower-case search-text table. Lessons from the 15M load test:
  - "Count + page + filter choices" over 2.8M receipt rows in one JSON query took 10–30 s; the counts must come from a small summary table and paging from a covering time index (read from the nearer end).
  - The planner guesses strpos() matches ~5% of rows, so a search joined in one query runs per-row subplans over every receipt (4 s). Find matching batch ids first in their own query, then look them up by id.
  - A one-letter search still scans everything (~4 s at 15M); accepted.
- Load tests: copy events with an `LT{k}-` prefix on event/batch ids; long DB jobs need a background shell with keep_alive (a `&` subshell dies). Delete + VACUUM FULL afterwards takes a while at 15M.
- Accepted differences: filter-option ties, tie order inside equal counts, the 100,000-row cap on the monthly Movements sheet.
- Per-item summaries can be rebuilt without a table lock if every save takes the item's lock after writing and before updating them; a save that reads a row's old owner (QC result, event) must lock that row id first, and take all its item locks in one sorted call, or concurrent moves corrupt counts / deadlock. Size rebuild pieces by elapsed time, not item count (items range from tens to thousands of events).
- `col = any($1)` with a single value hides an ordered index from the planner: one person's newest-50 page went 7 ms → 200+ s at 15M. Use `=` for one value on paged/ordered reads.

## Field usage (FO check-out durations)
- Per-check-out rows alone are not enough at 5 lakh/day (~2M per 30 days, ~5 s cold); reads need per-day sums, with the open check-outs (at most one per item) timed until now.
**Why:** measured on the 15M-event load test; day sums made the read ~0.1 s.
- Saves of one item must lock that item before recomputing its rows, or concurrent saves leave wrong "next movement" times.
- Day sums and open check-outs must be read in one SQL statement (one snapshot), or a save in between loses or double-counts a check-out's time.
- Load-test copies collapse into the same day rows, so real data compresses less than the test shows.

## Summary tables should hold copies, not event ids
- Joining a summary's event_id back to events costs ~5 random page reads per row at 15M events: a few thousand rows took 2–5 s cold (≈80 ms warm). Keep a copy of the event in the summary row instead.
- To pick one row per item from wide summary rows, sort the narrow key columns plus `ctid`, then fetch the winners by ctid in the same statement (sorting the wide rows spills to disk).
- Load test recipe (full steps in artifacts/inventorydb/scripts/LOAD-TEST.md): copy dev data to a scratch database, multiply events ×42 (new ids, times shifted back), drop event indexes during the insert and recreate after (~5 min total); a full summary rebuild then takes ~8 min. Drop the scratch DB afterwards.

## Coarser copies of the hourly totals
- Hourly totals only shrink ~7x; per-day rows barely help when they keep both sender and receiver, but per-day rows with one person column shrink ~15x and all-time rows ~60x. That cut the cold rig dashboard at 15M events from ~3.7 s to ~1.2 s.
- Copies updated by the same deltas inherit any error in the hourly rows they're adjusted from: a repair must refill them from the corrected rows, not just subtract the old ones.
- Coarse shared rows make concurrent edits deadlock (an edit's -1 then +1 touch them in opposite orders); saves retry on deadlock. Keep the retry if more copies are added. A burst of ~48 clashing edits hits only 0–1 deadlocks, so the event-totals test forces a real one with two crossed row locks to cover the retry.
- The DB tests run in a scratch database (created, schema applied, dropped per run), so they never fix or dirty the dev database; the post-merge script applies db/schema.sql to dev. The test command first checks db/schema.sql re-applies cleanly (empty DB twice + upgrade from the previous committed version), also in scratch databases. Keep every schema change idempotent, and no `create index concurrently`: tests run the file as one transaction and merges run it with psql -1 -f, so a failure rolls the whole file back (a separate test runs post-merge.sh's exact psql block with a failing line injected and checks exit 3 + nothing applied) — never put a commit or transaction-incompatible statement in it. The upgrade copies are seeded with up to 2,000 sampled real rows per table (read from the dev database), so a new constraint/unique index must fix or skip existing rows that break it first. The upgrade check also seeds a few known items/events/receipt edits/acks and fails if any seeded value changes or column is dropped — backfill only new columns.
- The 8-connection pool queues everything behind parallel 1–3 s reads, so a fast query can look slow in logs; the startup self-check of raw events is delayed so it doesn't compete with the first page loads.
- Background checks over raw events should run as many short statements that give way to page loads, not one long scan: with only 8 connections, one long read is enough to make pages queue.
- Time page loads on a production build: `next dev` dashboard loads take 3–4 s at 15M events even with no background work, while a production build takes ~0.3 s, so dev timings hide what you are trying to measure.
- Load-test gotchas: build old/new copies inside the workspace (Turbopack rejects node_modules outside its root), start servers with setsid and kill the group, and run long jobs as background tasks.
- Field usage day rows barely compress further: nearly every (day, item) row has a different FO, so coarser time buckets don't help (distinct item+FO pairs in 30 days ≈ rows). What made the read fast was reading fewer, sequential pages: item type and open check-outs kept on the day rows, a covering (item_type, day) index, and per-item+FO then per-item hash aggregation (count(distinct) pushes the planner onto the item index = random reads). Cold rig read went ~1,500 → ~130 page reads.
- The item-type classifier defaults unknown types to sd_card, so a missing (left-joined) items row also classifies as sd_card unless checked for null first.
- A per-row copy of an item's type must be re-synced on every item write under the per-item lock, not only when the writer saw a type change: a writer that read the type before another changed it sees "no change" and would leave stale copies.
- Shared-buffer eviction trick for "cold" timing: a forced index scan over a big slice of events (seq scans use a ring buffer and evict nothing); the host OS cache stays warm, so compare page reads, not just ms.
- Repairs of totals/copies should never recount or refill while holding saves: "table minus its source" per group is unchanged by saves (they move both in one transaction), so read the difference unlocked (under the recount lock only) and apply just the differing rows in a short locked transaction. Measured at ~15M-event scale: save hold went from ~13 s (full copy refill) / ~1.2 s (one-hour recount) to ~16 ms.
- A whole-table comparison can be split into paced pieces yet stay exact by running all pieces in one repeatable-read transaction on the connection already held for the recount lock (no extra pool slot). Accumulate in a temp table by plain appends, hash-partitioned, then add up each partition: upserting into a wide-key temp table was ~4x slower than appending (measured ~18 µs per conflicting row). Note `order by a, b desc` only reverses b: list `desc` per column for keyset paging.
- First fill of the copies uses the same unlocked difference read; since a difference holds while saves go on, it can also be applied in any number of short held transactions (a couple of thousand rows each, ~70 ms), so even an empty copy never holds saves for seconds. Set copies_built false before applying and true in the last piece.
- Difference-based fills/repairs never delete rows, so edits leave copy rows at n = 0 forever; a separate paced prune removes them. Re-check `n = 0` inside the delete while holding saves, so a row a save just revived is kept.
- Paced comparisons over a big summary table: size pieces by rows read (keyset pages of its primary key, halve/double the page to stay ~50–200 ms), not by time ranges. Hour ranges grown in quiet stretches (nights, gaps) overshoot into a dense stretch 8x too big; at ~15M events a cold 20k-row page of the hourly totals is ~1,500 disk reads, ~0.8 s.
- Measured at ~15M events: the all-time comparison itself doesn't slow pages (dashboard ~0.55 s with or without it), but a repair marks the copies unusable for its whole duration (~3.5 min under page load, since it yields to queued pages), and adding up the hourly rows instead makes dashboards ~2.5 s meanwhile. Decided (2026-12-07): pages keep using the copies during the comparison (same numbers as before the check) and switch to hourly rows only while differences are written.
  **Why:** the comparison was the whole slow window; the writes take milliseconds.
  Confirmed at 14.9M events (2026-12-07): a real repair (111 s) kept dashboards at median ~0.62 s (idle ~0.47 s, max 1.1 s). Results table in scripts/LOAD-TEST.md.
  Gotcha: to make the 10-minute check run `repair` (which also compares the all-time copies), corrupt a per-day row for today too; an all-time-only error is caught only by the daily check (30 min after start).
- The all-time copies can't be compared a day at a time, so the daily full check adds up older days' hourly rows in-process (paced) and reads the copy together with yesterday+today's hours in one statement; anything it flags is confirmed with the exact paced snapshot diff under the recount lock before mending. **Why:** saves keep landing in recent hours, so a non-snapshot comparison including them would always look wrong.
## Field usage over long ranges (up to a year)
- Distinct item+FO counts can't be summed from coarser per-pair rows (pairs barely repeat), so per-item rows over aligned power-of-two day spans (1..128 days) are used, each with its FO count and a sorted list of "days since this FO last used the item before the span"; a range = ~10-17 spans per item, FOs = Σ(pairs − gaps ≤ span start − range start). 366-day read went ~3-4 s → ~150 ms cold at 26k items.
**Why:** half-month bucket rows plus per-pair edge day rows were tried first and still took ~0.5 s warm (too many edge rows); dyadic spans need no edge rows.
- Span upkeep after a save must cover from the earliest to 366 days after the LATEST changed day (an event moved by over a year changes both ends), plus the check-out just before the earliest change.
- A rebuild that rewrites the day rows clears their prev-use days, so span reads must be switched off until the spans are refilled.
- SQL gotcha in tests: `select … except all A union all B` parses as `(… except all A) union all B`; wrap unions in a subquery.
## Rebuilding summary tables without a slow window
- Rebuild into side copies and swap them in, rather than in place; reads keep using the old rows meanwhile.
**Why:** an in-place rebuild after a layout change made field usage fall back to raw events (4–12 s at 3.5M events) for minutes after a deploy; with side copies it stayed 60–280 ms.
**How to apply:**
- A layout change to a summary table must keep a reader for the previous layout until the swap, or the slow window comes back.
- Choosing a table from the state row and querying it must be one locked unit against the swap / side-copy reset, or a read can hit a renamed or freshly emptied table.
- When testing "X waits for Y", probe for the specific lock (pg_locks), not "any session waits": background rebuilds waiting their turn give false positives.
- Load-test gotcha: a copy of the dev DB carries a "ready" state, so events multiplied into it leave the summaries silently stale until marked stale.
- A transaction that holds saves (`lock table events, items in share mode`) spends most of its "hold" waiting for the save already writing, and every new save queues behind that request, so saves waited for the slow save plus the hold (the flaky 300 ms fill check; the prune's tiny deletes "held" ~100 ms this way). Fix: bounded lock wait per try (lock_timeout, then back off and retry; last try unlimited).
  **Why:** environment stalls hit one save at a time; the bounded wait keeps the others from piling up behind it.
  **How to apply:** a test that keeps a write lock open while a hold waits must release it on its own timer, or the queued save deadlocks the test instead of failing it.
