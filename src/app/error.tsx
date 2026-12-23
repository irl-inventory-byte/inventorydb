"use client";

import { unstable_isUnrecognizedActionError } from "next/navigation";
import { useEffect } from "react";

/**
 * Page-level error screen. The common case after a Publish: a page opened before it still holds the old build's
 * save buttons, so pressing one (e.g. "Create trip") fails with "Server Action … was not found" and nothing is
 * saved. Reloading gets the new page, so that case reloads by itself (once a minute at most, so a real fault
 * can't loop) and asks the person to press the button again.
 */
const RELOAD_KEY = "reloadedForNewVersion";

function isOldPage(error: unknown): boolean {
  if (unstable_isUnrecognizedActionError(error)) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /Server Action .* was not found|older or newer deployment/i.test(msg);
}

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const oldPage = isOldPage(error);
  useEffect(() => {
    if (!oldPage) return;
    const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
    if (Date.now() - last > 60_000) {
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      window.location.reload();
    }
  }, [oldPage]);

  return (
    <main style={{ maxWidth: 560, margin: "64px auto", padding: "0 16px", lineHeight: 1.5 }}>
      <h1 style={{ fontSize: "1.3rem" }}>{oldPage ? "The app was just updated" : "Something went wrong"}</h1>
      <p>
        {oldPage
          ? "This page was opened before the update, so it couldn't save. Nothing was saved. Reload the page, fill it in again and press the button again."
          : "This page hit an error. Reload and try again; if it keeps happening, tell the admin."}
      </p>
      <p style={{ display: "flex", gap: 12 }}>
        <button type="button" onClick={() => window.location.reload()}>
          Reload page
        </button>
        {!oldPage && (
          <button type="button" onClick={() => reset()}>
            Try again
          </button>
        )}
      </p>
    </main>
  );
}
