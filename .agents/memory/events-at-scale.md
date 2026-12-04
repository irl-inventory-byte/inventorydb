---
name: Events table at 5 lakh rows/day
description: Why the inventory app never reads events whole and counts from running totals; how to check numbers did not change
---
The user confirmed (2026-12-04) the app must handle ~5 lakh events per day, and chose app-maintained hourly totals ("daily totals") over index tuning for movement counts.
**Why:** holding the history in memory hung the 2 GB production VM; at 15M rows a raw GROUP BY is a 9 GB scan (8–48 s per count) that also evicts the cache and slows unrelated index lookups.
**How to apply:**
- Totals only compress ~7x (about one row per handover batch); summaries keyed by batch or person won't shrink much further.
- Saves and recounts must keep the lock order (events, items, then totals) and recounts stay serialized, or saves deadlock / events get counted twice; the concurrency test in the npm test chain covers this.
- To prove a change kept the numbers, diff page text between the pre-change code (git archive into /tmp; git worktree is blocked) and the new code with the same signed-in cookie; restart both servers first, the dashboard page cache serves results up to 10 min old.
- Accepted differences: filter-option ties, tie order inside equal counts, the 100,000-row cap on the monthly Movements sheet.
