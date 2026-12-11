/** Posts one-off admin alerts (receipt emails stopping, field usage spans check streaks) to the Slack channel. */
export type SlackPoster = (text: string) => Promise<void>;

/** Published app only (like the Need attention posts), so the dev server never posts to the real channel. */
export const publishedSlackPoster: SlackPoster = async (text) => {
  if (process.env.NODE_ENV !== "production" || process.env.REPLIT_DEPLOYMENT !== "1") return;
  const { postSlackText } = await import("./slack-attention");
  await postSlackText(text);
};

/** Fire and forget: never awaited by the caller, never throws (a failed post is only logged). */
export function postInBackground(poster: SlackPoster, text: string, logTag: string): void {
  void Promise.resolve()
    .then(() => poster(text))
    .catch((e) => console.error(`${logTag} Could not post the alert to Slack:`, e));
}

/** The published app's address (https://host), or "" when unknown. */
export function appBaseUrl(): string {
  const host = (process.env.REPLIT_DOMAINS ?? "").split(",")[0];
  return host ? `https://${host}` : "";
}
