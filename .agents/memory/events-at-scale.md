---
name: Events table at 5 lakh rows/day
description: Rules for any code that reads events in the inventory app, and how parity with the old in-memory numbers was checked
---
The user confirmed (2026-12-04) the app must handle ~5 lakh events per day. Events are never loaded whole; every event-derived number is a SQL aggregate with an in-memory twin for tests and non-Postgres backends.
**Why:** holding the history in memory hung the 2 GB production VM, and at this rate one month is ~15M rows.
**How to apply:**
- Add new event numbers as a store method (SQL in the Postgres backend, the same logic in memory) plus an index; never call list("events").
- Check parity by running the pre-change code (git archive into /tmp, copy node_modules, next dev on another port) and diffing page text against the new code with the same signed-in cookie. Restart both servers first: the dashboard page cache serves results up to 10 min old, which looks like a real difference.
- Turbopack dev sometimes keeps serving an old server chunk after edits to store files; restart the workflow before trusting an error.
- Filter-option ties, tie order inside equal counts, and the 100,000-row cap on the monthly Movements sheet are the accepted differences.
