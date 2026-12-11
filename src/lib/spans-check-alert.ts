import type { SpansCheckStatus } from "./store/fo-checkouts";
import { appBaseUrl, postInBackground, publishedSlackPoster, type SlackPoster } from "./slack-alert";

/**
 * Tells admins on Slack when the daily field usage spans check (FoCheckouts.checkSpans) keeps fixing items or
 * keeps failing, so a save-path bug is noticed within a day instead of only on the Move database page.
 *
 * One message per streak: posted when a streak reaches two checks in a row (fixingRuns / failedRuns become 2),
 * never for the third or later check of the same streak, and never for a check where everything matched.
 * A failed check leaves a fixing streak running (see noteSpansCheck), so it neither ends nor restarts it.
 * The message is stored as owed (fo_spans_check.alert_text) with the check's result and cleared once Slack took
 * it, so a Slack outage or a restart right after the check only delays it (FoCheckouts.deliverSpansCheckAlert).
 * Once a streak alert was due, the first clean check after it (no error, nothing fixed) owes one short
 * "back to normal" message, so admins can tell from Slack that a fix worked (fo_spans_check.announced keeps
 * whether a streak was announced). Clean checks with no announced streak stay quiet.
 */
const g = globalThis as unknown as { __spansAlertPoster?: SlackPoster };

/** Replaces how the alerts are posted (tests); pass undefined to restore the real poster. */
export function setSpansCheckAlertPoster(poster: SlackPoster | undefined) {
  g.__spansAlertPoster = poster;
}

/**
 * The Slack message for this check's status, or null when nothing should be posted. Pure.
 * `announced`: a streak alert was due before this check and no clean check has come since.
 */
export function spansCheckAlertText(st: SpansCheckStatus, baseUrl = "", announced = false): string | null {
  const link = baseUrl ? `\n<${baseUrl}/admin/database-move|Open the Move database page>` : "";
  if (!st.error && !st.fixed) {
    return announced ? `:white_check_mark: *The daily field usage spans check is back to normal:* all ${st.checked} items matched again.` : null;
  }
  if (st.error) {
    if (st.failedRuns !== 2) return null;
    return `:warning: *The daily field usage spans check has failed 2 times in a row.*\nLast error: ${st.error}\nField usage over long ranges may be wrong until it runs again.${link}`;
  }
  if (!st.fixed || st.fixingRuns !== 2) return null;
  const more = st.fixed > st.fixedItems.length ? `, ... (${st.fixed} items in all)` : "";
  return `:warning: *The daily field usage spans check had to fix items 2 times in a row.* Saves are probably keeping the spans wrong (a bug).\nFixed this time: ${st.fixedItems.join(", ")}${more}${link}`;
}

/** The alert text due for this status (with the app's link), or null. */
export function spansCheckAlertDue(st: SpansCheckStatus, announced = false): string | null {
  return spansCheckAlertText(st, appBaseUrl(), announced);
}

/** Whether a streak alert is outstanding after this check, given whether one was before it. Pure. */
export function spansStreakAnnounced(st: SpansCheckStatus, announced: boolean): boolean {
  if (!st.error && !st.fixed) return false;
  return announced || spansCheckAlertText(st, "", announced) !== null;
}

/**
 * Posts `text` and resolves once Slack took it; rejects when the post failed or took longer than `timeoutMs`
 * (the caller then keeps the alert owed and tries again later, see FoCheckouts.deliverSpansCheckAlert).
 */
export async function postSpansCheckAlert(text: string, timeoutMs = 20_000): Promise<void> {
  const poster = g.__spansAlertPoster ?? publishedSlackPoster;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      poster(text),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Slack did not answer within ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Posts the alert for this status in the background when due, without keeping it owed (used only when the
 * check's result could not be stored in the database). Never throws, never waits for Slack.
 */
export function alertSpansCheck(st: SpansCheckStatus, announced = false): void {
  const text = spansCheckAlertDue(st, announced);
  if (text) postInBackground(g.__spansAlertPoster ?? publishedSlackPoster, text, "[fo checkouts]");
}
