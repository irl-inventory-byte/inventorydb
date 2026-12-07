import type { Store } from "./store";
import { getStore } from "./store";
import { isEmailSettingsError } from "./receipt-email";
import { istTimestamp } from "./time";

/**
 * Keeps admins told when receipt emails can't go out because of a settings mistake.
 *
 * archiveReceipt() swallows email errors on purpose (a handover must still save), so a bad SMTP setting
 * used to show up only in the server log. Now the latest settings error is kept in the settings tab
 * under EMAIL_PROBLEM_KEY and shown on the home page to admins, until the next receipt email goes out.
 * Slack also gets one message when the problem starts (not one per failed handover) and one when emails
 * go out again. Posting happens in the background: a slow or failing Slack never holds up or fails a save.
 */
export const EMAIL_PROBLEM_KEY = "receipt_email_settings_error";

export type EmailSettingsProblem = {
  /** What is wrong, e.g. "Receipt email needs SMTP_USER and SMTP_PASS in Vercel settings." */
  message: string;
  /** The batch whose receipt email failed most recently. */
  batchId: string;
  /** When it first failed (IST), kept across repeats until an email goes out again. */
  since: string;
  /** When it last failed (IST). */
  lastAt: string;
};

// Whether a stored problem might exist, so a successful send only reads the settings tab when needed.
// Starts true: a problem may have been stored before this server started (or by another instance).
const g = globalThis as unknown as {
  __emailProblemMaybeStored?: boolean;
  /** This server already posted "emails stopped" and has not posted "going out again" since. */
  __emailAlertDownPosted?: boolean;
  /** `since` of the last problem announced as cleared, so concurrent successful sends post once. */
  __emailAlertClearedSince?: string;
  __emailAlertPoster?: SlackPoster;
};

export type SlackPoster = (text: string) => Promise<void>;

/** Published app only (like the Need attention posts), so the dev server never posts to the real channel. */
const defaultPoster: SlackPoster = async (text) => {
  if (process.env.NODE_ENV !== "production" || process.env.REPLIT_DEPLOYMENT !== "1") return;
  const { postSlackText } = await import("./slack-attention");
  await postSlackText(text);
};

/** Replaces how Slack alerts are posted (tests); pass undefined to restore the real poster. */
export function setEmailAlertPoster(poster: SlackPoster | undefined) {
  g.__emailAlertPoster = poster;
}

/** Fire and forget: never awaited by a save, never throws. */
function announce(text: string) {
  const poster = g.__emailAlertPoster ?? defaultPoster;
  void Promise.resolve()
    .then(() => poster(text))
    .catch((e) => console.error("[receipt-email] Could not post the email alert to Slack:", e));
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "EmailSettingsError") return message;
  // The mail server refused the sign-in (EAUTH).
  return `The email server refused the SMTP_USER / SMTP_PASS sign-in: ${message}`;
}

function parse(value: string, updatedAt: string): EmailSettingsProblem | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<EmailSettingsProblem>;
    if (!v.message) return null;
    return { message: v.message, batchId: v.batchId ?? "", since: v.since || updatedAt, lastAt: v.lastAt || updatedAt };
  } catch {
    return null;
  }
}

async function write(store: Store, value: string, now: Date) {
  const row = { key: EMAIL_PROBLEM_KEY, value, updated_at: istTimestamp(now), updated_by: "receipt-email", updated_by_name: "Receipt email" };
  try {
    await store.upsert("settings", [row]);
  } catch {
    // First write ever: the "settings" tab may not exist yet.
    await store.init();
    await store.upsert("settings", [row]);
  }
}

/** The stored settings problem, or null when receipt emails are working (or no problem was ever seen). */
export async function readEmailSettingsProblem(store: Store = getStore()): Promise<EmailSettingsProblem | null> {
  const row = (await store.list("settings")).find((s) => s.key === EMAIL_PROBLEM_KEY);
  return row ? parse(row.value, row.updated_at) : null;
}

/**
 * Records a settings error for the admin notice. Other errors are ignored (returns false). Never throws:
 * failing to store the notice must not change what happens to the handover or its receipt.
 */
export async function noteEmailSettingsProblem(
  error: unknown,
  batchId: string,
  store: Store = getStore(),
  now = new Date(),
): Promise<boolean> {
  if (!isEmailSettingsError(error)) return false;
  try {
    const message = describe(error);
    const previous = await readEmailSettingsProblem(store);
    const lastAt = istTimestamp(now);
    const problem: EmailSettingsProblem = { message, batchId, since: previous?.since || lastAt, lastAt };
    g.__emailProblemMaybeStored = true;
    // First failure of this problem: tell Slack once. Later failures (stored problem) stay quiet.
    if (!previous && !g.__emailAlertDownPosted) {
      g.__emailAlertDownPosted = true;
      announce(`:warning: *Receipt emails have stopped going out* (since ${lastAt} IST, first seen on batch ${batchId}).\n${message}\nHandovers still save; receipts will email again once the settings are fixed.`);
    }
    await write(store, JSON.stringify(problem), now);
  } catch (e) {
    console.error("[receipt-email] Could not store the email settings notice for admins:", e);
  }
  return true;
}

/** Clears the notice after a receipt email went out. Cheap when nothing is stored. Never throws. */
export async function clearEmailSettingsProblem(store: Store = getStore(), now = new Date()): Promise<void> {
  if (g.__emailProblemMaybeStored === false) return;
  try {
    const problem = await readEmailSettingsProblem(store);
    if (problem) {
      await write(store, "", now);
      console.log("[receipt-email] Receipt emails are going out again; cleared the admin notice.");
      if (g.__emailAlertClearedSince !== problem.since) {
        g.__emailAlertClearedSince = problem.since;
        g.__emailAlertDownPosted = false;
        announce(`:white_check_mark: *Receipt emails are going out again* (they had stopped since ${problem.since} IST).`);
      }
    }
    g.__emailProblemMaybeStored = false;
  } catch (e) {
    console.error("[receipt-email] Could not clear the email settings notice for admins:", e);
  }
}
