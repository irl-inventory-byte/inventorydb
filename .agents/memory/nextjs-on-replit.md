---
name: Next.js app behind the Replit proxy
description: Why the Next app needs AUTH_URL and npm (not pnpm), and the package-firewall Next version constraint
---
- Behind the Replit proxy, Next middleware sees request.nextUrl origin as 0.0.0.0:5000; Auth.js then builds bad callbackUrls. Setting AUTH_URL fixes it (reqWithEnvURL).
**Why:** observed sign-in redirect with callbackUrl=https://0.0.0.0:5000/...
**How to apply:** keep AUTH_URL injected in both dev and prod commands; if a custom domain is added, set AUTH_URL explicitly in production.
- Workflow dev `run` must be a plain string; an args array with bash -c lost the env export.
- Replit's package firewall blocks Next 16.3.x and 16.4.0 (critical CVE); 16.4.3+ allowed.

## Production memory (inventorydb)
- Events used to be held whole in memory (~350K rows); since the 5 lakh events/day scale-up they are read only through SQL aggregates/pages. See events-at-scale.md.
- Node's default heap limit crashed the Reserved VM (OOM at ~925 MB heap). **Why:** default heap is a fraction of RAM. **How to apply:** keep the start script that sets --max-old-space-size from machine RAM; recommend ≥4 GB VMs.

## Dashboard render cache (single-process VM)
- The dashboard is reused for 60s per user+role+filters (`cachedRender`); any write through the store bumps a data version that drops all kept results.
- **Why:** on a Reserved VM one Node process handles everything; a 5–25s dashboard render blocked every other user's click and froze prod. Vercel hid this with parallel instances.
- **How to apply:** any new heavy page should use the same helper; any new write path must go through the store (CachedBackend) so the version bumps. Event rows are shared, not copied, per read — never mutate an event row you read.

## Per-event Date work is the dashboard's main CPU cost
Building `new Date()` / `toISOString()` per event (~350K rows, several passes per render) dominated dashboard render time; Next also wraps the Date constructor on the server, making it slower. Use the memoized `timeOf` / `istDay` / `istHourOf` helpers in lib/time.ts in any loop over events.
**Why:** profiling (node --cpu-prof on `next start`, mapped via .next/server chunk source maps) showed it; switching cut an uncached dashboard from ~3.5s to ~1.3s.
**How to apply:** profile before optimizing; never add per-event Date construction in hot loops.

## Supabase latency, not CPU, made "first click after idle" slow
Each Supabase request is ~0.3s and changed tables are fully re-downloaded (qc_checks ~13s, acknowledgments ~7s), so a blocking refresh after the old 15s TTL made the first request after a quiet spell take 10–15s. Reads are now stale-while-revalidate with a 1-minute warm timer and a startup preload.
**Why:** measured per-table download times on a prod build; dashboard after idle dropped from ~10–15s to ~1.3s.
**How to apply:** keep page reads off the network path; if staleness becomes a problem, shorten the warm interval rather than reintroducing blocking reads.

## Under-1-second target (user requirement)
The user wants every page/action under 1 second. Measured server times after optimisation: dashboard ~0.1–0.2 s when cached, ~0.6–0.9 s on a fresh render; everything else under 0.6 s. Supabase is ~0.34 s per request from the Replit (US) side, so each save costs at least one such round trip.
**Why:** the user asked for "everything under 1 second" after the idle-slowness fix.
**How to apply:** when adding page logic, keep whole-history passes to one or two, and keep HTML small (per-row dropdowns of hundreds of options and unpaginated logs made admin pages 7–10 MB).

## Supabase → Replit Postgres move
- Never write test data to Supabase from dev: it is the live production database until production switches. Stub Supabase writes in any switch test.
- Supabase _seq can commit out of order under concurrent writes, so the final copy must run with saves held and be backed by count checks plus event-id reconciliation.

## Receipt archive (Drive)
- Receipt PDFs must go to the "IRL Inventory Receipts" Shared Drive (RECEIPTS_DRIVE_FOLDER_ID). The old default folder is in a person's My Drive, and the service account can't upload there ("no storage quota"). The Vercel env var wasn't carried over to Replit.
- The dev GOOGLE_PRIVATE_KEY secret has spaces where newlines should be. Rebuild the PEM before using it in ad-hoc scripts.

## Event volume target
- On 2026-12-04 the user confirmed they expect **5 lakh events per day** (versus ~8k/day and ~4k items at the time). **Why:** user stated it twice. **How to apply:** never load the full events table or even a day of it into memory. Aggregate in SQL and use `store.events(query)` or `getEventsByIds`.

## Publish schema copy: no special float defaults
Publish's dev→prod schema diff writes a `'-Infinity'::double precision` column default as bare `-Infinity`, which Postgres reads as a column reference ("cannot use column reference in DEFAULT expression") and the publish fails.
**Why:** hit when rig_board_state.t had default '-Infinity'.
**How to apply:** never use Infinity/NaN column defaults; have the app supply the value in its insert instead.

## Google service account key loses line breaks
GOOGLE_PRIVATE_KEY as stored in Replit secrets has no line breaks (spaces instead), so googleapis fails with "DECODER routines::unsupported" and every lookup sheet (SD card, mobile, power bank, rig) silently stops loading.
**Why:** secrets box flattens multi-line PEMs. **How to apply:** always read the key through the shared googlePrivateKey() helper (rebuilds 64-char PEM lines); never `.replace(/\\n/g, "\n")` the raw env var in new code.

- CSS modules: `next build` (Turbopack) rejects bare element selectors like `details > summary` ("not pure"), but `next dev` does not complain. Every rule needs a local class. **Why:** a publish failed on this. **How to apply:** run `npx next build` before suggesting Publish after adding CSS modules.
