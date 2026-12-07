"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Floating "Home" button, bottom-right beside the sound and theme buttons, on every page (rendered once in layout.tsx), so any page can jump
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
        bottom: 16,
        right: 112, // next to the sound (right: 64) and theme (right: 16) buttons
        zIndex: 9999,
        height: 40,
        padding: "0 14px",
        borderRadius: 20,
        border: "1px solid var(--muted-text)",
        background: "var(--background)",
        color: "var(--foreground)",
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontWeight: 600,
        fontSize: 14,
        textDecoration: "none",
        boxShadow: "0 2px 10px rgba(0,0,0,0.18)",
      }}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 10.5 12 3l9 7.5" />
        <path d="M5 9.5V21h14V9.5" />
      </svg>
      Home
    </Link>
  );
}
