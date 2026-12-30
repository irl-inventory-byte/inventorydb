"use client";

import { useState } from "react";

/**
 * Download the Item status Excel with a visible state: "Preparing…" while the server builds it, then
 * the file is saved, or a clear message says what went wrong (signed out, no access, server error).
 * A plain <a download> gave no feedback at all, and some phone browsers ignore it.
 */
export default function DownloadExcel({ href, label, style }: { href: string; label: string; style: React.CSSProperties }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<{ message: string; retryable: boolean } | null>(null);

  const go = async () => {
    setError(null);
    setState("busy");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120_000);
    try {
      const res = await fetch(href, { signal: ctrl.signal, cache: "no-store", credentials: "same-origin" });
      const type = res.headers.get("content-type") ?? "";
      if (res.redirected && /\/login/.test(res.url)) throw new Error("You were signed out. Sign in again and retry.");
      if (res.redirected && /denied=1/.test(res.url)) throw new Error("Your login doesn't have access to this download.");
      if ((res.status === 400 || res.status === 404) && href.split("?")[0] === "/api/inventory-status/daily") {
        const params = new URLSearchParams(href.split("?")[1]);
        const day = params.get("day");
        const compare = params.get("compare");
        // Without an explicit day, the route compares against the latest saved date.
        if (res.status === 404 || (compare && (!day || day === compare))) {
          setState("idle");
          setError({
            message: res.status === 400
              ? "Both dates are the same. Choose two different saved dates to compare."
              : "A selected inventory date is no longer available. Refresh the page and choose from the available dates.",
            retryable: false,
          });
          return;
        }
      }
      if (!res.ok || !type.includes("spreadsheetml")) throw new Error(`The file couldn't be made (error ${res.status}). Try again.`);
      const blob = await res.blob();
      if (blob.size === 0) throw new Error("The Excel file was empty. Try again.");
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "Item-status.xlsx";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState("done");
    } catch (e) {
      setState("idle");
      setError({
        retryable: true,
        message: e instanceof DOMException && e.name === "AbortError"
          ? "The file took too long. Try again in a minute."
          : e instanceof Error && e.message
            ? e.message
            : "The download failed. Check your connection and try again.",
      });
    } finally {
      clearTimeout(timer);
    }
  };

  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 4 }}>
      <button type="button" onClick={go} disabled={state === "busy"} style={{ ...style, background: "none", color: "inherit", font: "inherit", fontWeight: 600, cursor: state === "busy" ? "wait" : "pointer" }}>
        {state === "busy" ? "Preparing the Excel file…" : `⬇ ${label}`}
      </button>
      {state === "done" && <span style={{ color: "var(--good)", fontSize: "0.85rem" }}>Downloaded. Check your Downloads folder.</span>}
      {error && (
        <span role="alert" style={{ color: "var(--critical)", fontSize: "0.85rem" }}>
          {error.message}
          {error.retryable && <> <a href={href} download>Or try the direct link</a></>}
        </span>
      )}
    </span>
  );
}
