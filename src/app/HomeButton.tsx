"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Floating "Home" button, top-right, filled blue so it's easy to spot, on every page (rendered once in layout.tsx), so any page can jump
 * straight to the home page. Hidden on the home page itself, the sign-in page and the FO acknowledgement
 * links (opened by people who don't sign in), and when printing.
 */
export default function HomeButton() {
  const path = usePathname() ?? "/";
  if (path === "/" || path.startsWith("/login") || path.startsWith("/handover/ack")) return null;
  return (
    <Link
      href="/"
      className="home-button"
      aria-label="Go to the home page"
      title="Home"
      style={{
        position: "fixed",
        top: 12,
        right: 16,
        zIndex: 9998, // the "Loading…" label (z 9999) may briefly cover it while a page opens
        height: 42,
        padding: "0 18px",
        borderRadius: 21,
        border: "2px solid var(--rule)",
        background: "var(--btn-bg)",
        color: "var(--btn-text)",
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontWeight: 700,
        fontSize: 15,
        textDecoration: "none",
        boxShadow: "0 3px 12px rgba(37,99,235,0.45)",
      }}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 10.5 12 3l9 7.5" />
        <path d="M5 9.5V21h14V9.5" />
      </svg>
      Home
    </Link>
  );
}
