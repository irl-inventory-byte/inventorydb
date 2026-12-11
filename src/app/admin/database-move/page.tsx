import { requireDatabaseMoveOwner } from "@/lib/authz";
import { getSwitching } from "@/lib/store";
import { currentJob } from "@/lib/store/move";
import { formatIst } from "@/lib/time";
import styles from "../admin.module.css";
import BackLink from "../../BackLink";
import { checkNow, copyNow, dismissSpansAlert, rebuildReceipts, rebuildSummaries, rebuildTotals, sendSpansAlertNow, switchNow } from "./actions";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  nodb: "Replit's database is not connected to this app (DATABASE_URL is missing).",
  busy: "A copy or check is already running. Wait for it to finish.",
  done: "The app already uses Replit's database.",
  confirm: 'Type SWITCH in the box to confirm.',
  alertNotSent:
    "The spans check alert was not sent: Slack refused it (check that Slack is connected), or another server is sending it right now. It is still retried automatically.",
  alertGone: "That spans check alert was no longer waiting (already sent, dismissed, or replaced by a newer one).",
  alertDismissFailed: "Could not dismiss the spans check alert (the database was busy). Try again.",
};

const NOTICES: Record<string, string> = {
  alertSent: "The spans check alert was sent to Slack.",
  alertDismissed: "The spans check alert was dismissed and will not be sent.",
};

/**
 * Admin-only: move the data from Supabase to Replit's database (see lib/store/move.ts for how nothing is lost).
 */
export default async function DatabaseMovePage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  await requireDatabaseMoveOwner();
  const { error, notice } = await searchParams;
  const sw = getSwitching();
  if (sw) await sw.whenReady().catch(() => undefined);
  const job = currentJob();
  const running = !!job && !job.finishedAt;
  const onReplit = sw?.state === "postgres";
  const totals = onReplit ? await sw.postgres.totals.status() : null;
  const fo = onReplit ? await sw.postgres.fo.status() : null;
  const sums = onReplit ? await sw.postgres.summaries.status() : null;
  const receipts = onReplit ? await sw.postgres.receiptHeads.status() : null;

  return (
    <main className={styles.pageWide}>
      {/* While a job runs, reload every 3 s to show its progress. */}
      {running && <meta httpEquiv="refresh" content="3" />}
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Move database</h1>

      {error && ERRORS[error] && <p className={styles.error}>{ERRORS[error]}</p>}
      {notice && NOTICES[notice] && <p className={styles.ok}>{NOTICES[notice]}</p>}

      <p>
        <strong>Now using:</strong> {!sw ? "Supabase (Replit's database not connected)" : onReplit ? "Replit's database" : "Supabase"}
      </p>

      {sw && !onReplit && (
        <>
          <p className={styles.muted}>
            <strong>1. Copy and check</strong> (optional, safe at any time): copies every table from Supabase into
            Replit&apos;s database while the app keeps working on Supabase, then compares row counts. Takes a few
            minutes. Nothing in Supabase is changed.
          </p>
          <form action={copyNow}>
            <button type="submit" disabled={running}>
              Copy and check
            </button>
          </form>

          <p className={styles.muted} style={{ marginTop: 24 }}>
            <strong>2. Switch</strong>: copies everything again, then holds new saves for a few seconds (they wait,
            nothing is refused), copies the last changes, checks every table, and only then moves the app to
            Replit&apos;s database. The held saves then go through there. If any check fails, the app stays on
            Supabase. Supabase is left as it is, as a backup.
          </p>
          <form action={switchNow} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input name="confirm" placeholder="Type SWITCH" aria-label="Type SWITCH to confirm" autoComplete="off" />
            <button type="submit" disabled={running}>
              Switch to Replit&apos;s database
            </button>
          </form>
        </>
      )}

      {sw && (
        <>
          <p className={styles.muted} style={{ marginTop: 24 }}>
            <strong>Compare everything</strong>: compares every row of every table, including every event, between
            Supabase and Replit&apos;s database. Takes a few minutes. After the switch, new saves are only in
            Replit&apos;s database, so they show as differences.
          </p>
          <form action={checkNow}>
            <button type="submit" disabled={running}>
              Compare everything
            </button>
          </form>
        </>
      )}

      {totals && (
        <section style={{ marginTop: 28 }}>
          {/* While the totals are rebuilt, reload every 5 s to show progress. */}
          {(totals.rebuilding || fo?.rebuilding) && !running && <meta httpEquiv="refresh" content="5" />}
          <h2>Movement totals</h2>
          <p className={styles.muted}>
            Dashboards count movements from running totals per hour, which every save keeps up to date, instead of
            reading every movement. The last two days are compared with the movements every 10 minutes and any
            hour that differs is recounted.
          </p>
          <p>
            <strong>Status:</strong>{" "}
            {totals.rebuilding
              ? `rebuilding, ${totals.rebuilding.done} of ${totals.rebuilding.total} days done`
              : totals.ready
                ? `ready${totals.builtAt ? `, last rebuilt ${formatIst(totals.builtAt)} IST` : ""}${totals.copiesBuilt ? "" : " (all-time and per-day copies still being filled)"}`
                : "not ready: pages count every movement (slow) until a rebuild finishes"}
          </p>
          {totals.lastRepair && <p className={styles.muted}>Last fix: {totals.lastRepair}</p>}
          {totals.lastError && <p className={styles.error}>{totals.lastError}</p>}
          {fo && (
            <p>
              <strong>Field usage (FO check-outs):</strong>{" "}
              {fo.rebuilding
                ? `rebuilding, ${fo.rebuilding.done} of ${fo.rebuilding.total} events done`
                : fo.ready
                  ? `ready${fo.builtAt ? `, last rebuilt ${formatIst(fo.builtAt)} IST` : ""}`
                  : "not ready: field usage reads every movement (slow) until a rebuild finishes"}
            </p>
          )}
          {fo?.lastError && <p className={styles.error}>{fo.lastError}</p>}
          {fo && (
            <p className={styles.muted}>
              <strong>Daily check of field usage spans:</strong>{" "}
              {!fo.spansCheck
                ? "not run yet (first run about 45 minutes after the server starts, then once a day)"
                : fo.spansCheck.error
                  ? `failed ${formatIst(fo.spansCheck.at)} IST`
                  : `last run ${formatIst(fo.spansCheck.at)} IST: checked ${fo.spansCheck.checked.toLocaleString("en-IN")} items, ${
                      fo.spansCheck.fixed
                        ? `fixed ${fo.spansCheck.fixed.toLocaleString("en-IN")} (${fo.spansCheck.fixedItems.join(", ")}${fo.spansCheck.fixed > fo.spansCheck.fixedItems.length ? ", ..." : ""})`
                        : "all matched"
                    }`}
            </p>
          )}
          {fo?.spansCheck?.error && (
            <p className={styles.error}>
              Check of the spans failed{fo.spansCheck.failedRuns > 1 ? ` ${fo.spansCheck.failedRuns} times in a row` : ""}: {fo.spansCheck.error}
            </p>
          )}
          {fo?.spansCheck && fo.spansCheck.fixingRuns > 1 && (
            <p className={styles.error}>
              Warning: the last {fo.spansCheck.fixingRuns} checks in a row each had to fix items. Saves are probably
              keeping the spans wrong; report this so it can be looked into.
            </p>
          )}
          {fo?.spansCheck?.alertOwedSince && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <p className={styles.error} style={{ flex: "1 1 320px" }}>
                A Slack alert about the spans check is still waiting to be sent, since the check of{" "}
                {formatIst(fo.spansCheck.alertOwedSince)} IST. It is retried after each check and every few minutes; if this
                stays, check that Slack is connected.
              </p>
              <form action={sendSpansAlertNow}>
                <button type="submit">Try sending now</button>
              </form>
              <form action={dismissSpansAlert}>
                <input type="hidden" name="alertAt" value={fo.spansCheck.alertOwedSince} />
                <button type="submit">Dismiss</button>
              </form>
            </div>
          )}
          {fo?.spansCheck?.alertOwedSince && fo.spansCheck.alertLastError && (
            <p className={styles.error}>
              Last try to send it, {formatIst(fo.spansCheck.alertLastTriedAt)} IST, failed: {fo.spansCheck.alertLastError}
            </p>
          )}
          <p className={styles.muted}>
            <strong>Rebuild</strong>: recounts the totals and the FO check-outs from every movement, one day at a time. Each day holds new
            saves for a few seconds (they wait, nothing is refused). Pages keep working meanwhile.
          </p>
          <form action={rebuildTotals}>
            <button type="submit" disabled={!!totals.rebuilding}>
              Rebuild totals and FO check-outs
            </button>
          </form>
        </section>
      )}

      {sums && (
        <section style={{ marginTop: 28 }}>
          {sums.rebuilding && !running && !totals?.rebuilding && <meta httpEquiv="refresh" content="5" />}
          <h2>Item summaries</h2>
          <p className={styles.muted}>
            Each item&apos;s latest movements and the rig FO / IFO leaderboard are kept per item, and every save keeps
            them up to date, so dashboards do not look through each item&apos;s whole history.
          </p>
          <p>
            <strong>Status:</strong>{" "}
            {sums.rebuilding
              ? `rebuilding, ${sums.rebuilding.done} of ${sums.rebuilding.total} items done`
              : sums.ready
                ? `ready${sums.builtAt ? `, last rebuilt ${formatIst(sums.builtAt)} IST` : ""}`
                : "not ready: pages look through every item's history (slow) until a rebuild finishes"}
          </p>
          {sums.lastError && <p className={styles.error}>{sums.lastError}</p>}
          <p className={styles.muted}>
            <strong>Rebuild</strong>: works the summaries out again from every movement and QC result, a few items at
            a time. Saves carry on meanwhile; a save on an item being recounted waits a moment.
          </p>
          <form action={rebuildSummaries}>
            <button type="submit" disabled={!!sums.rebuilding}>
              Rebuild summaries
            </button>
          </form>
        </section>
      )}

      {receipts && (
        <section style={{ marginTop: 28 }}>
          {receipts.rebuilding && !running && !totals?.rebuilding && <meta httpEquiv="refresh" content="5" />}
          <h2>Receipts list</h2>
          <p className={styles.muted}>
            The Receipts page reads one ready-made row per handover, which every save, edit and delete keeps up to
            date, instead of looking through every movement.
          </p>
          <p>
            <strong>Status:</strong>{" "}
            {receipts.rebuilding
              ? `rebuilding, ${receipts.rebuilding.done} of ${receipts.rebuilding.total} batches done`
              : receipts.ready
                ? `ready${receipts.builtAt ? `, last rebuilt ${formatIst(receipts.builtAt)} IST` : ""}`
                : "not ready: the Receipts page reads every movement (slow) until a rebuild finishes"}
          </p>
          {receipts.lastError && <p className={styles.error}>{receipts.lastError}</p>}
          <p className={styles.muted}>
            <strong>Rebuild</strong>: works out every receipt again from the movements, a few thousand handovers at a
            time. Each part holds new saves for a moment (they wait, nothing is refused).
          </p>
          <form action={rebuildReceipts}>
            <button type="submit" disabled={!!receipts.rebuilding}>
              Rebuild receipts
            </button>
          </form>
        </section>
      )}

      {job && (
        <section style={{ marginTop: 28 }}>
          <h2>
            {job.kind === "switch" ? "Switch" : job.kind === "check" ? "Compare" : "Copy and check"}:{" "}
            {running ? "running" : job.ok ? "finished" : "failed"}
          </h2>
          <p className={styles.muted}>
            Started {formatIst(job.startedAt)} IST by {job.by}
            {job.finishedAt ? `, finished ${formatIst(job.finishedAt)} IST` : ""}
            {job.heldMs !== undefined ? `. Saves were held for ${(job.heldMs / 1000).toFixed(1)} s` : ""}.
          </p>
          {running && <p>{job.step}…</p>}
          {job.error && <p className={styles.error}>{job.error}</p>}
          {job.ok && job.kind === "switch" && <p className={styles.ok}>Switched. The app now uses Replit&apos;s database.</p>}

          {job.report && (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Table</th>
                  <th scope="col">Supabase rows</th>
                  <th scope="col">Replit rows</th>
                  <th scope="col">Same</th>
                  <th scope="col">Note</th>
                </tr>
              </thead>
              <tbody>
                {job.report.map((r) => (
                  <tr key={r.tab}>
                    <td>{r.tab}</td>
                    <td>{r.supabase === null ? "—" : r.supabase.toLocaleString("en-IN")}</td>
                    <td>{r.replit.toLocaleString("en-IN")}</td>
                    <td>{r.same ? "Yes" : "No"}</td>
                    <td>{r.note ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <details style={{ marginTop: 12 }} open={running}>
            <summary>Details</summary>
            <pre style={{ whiteSpace: "pre-wrap", fontSize: "0.8rem" }}>{job.log.join("\n")}</pre>
          </details>
        </section>
      )}
    </main>
  );
}
