import DropdownCloser from "./DropdownCloser";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import NavProgress from "./NavProgress";
import SoundToggle from "./SoundToggle";
import ThemeToggle from "./ThemeToggle";
import HomeButton from "./HomeButton";
import "./globals.css";

// Theme (user, later on 2026-12-21): follows the device's light/dark setting, and the moon/sun button
// (ThemeToggle) overrides it; the choice is kept in localStorage "theme". Runs before <body> paints, so
// the page never flashes the wrong theme. With no saved choice, a change of the device setting applies at once.
const NO_FLASH_THEME_SCRIPT = `
(function () {
  try {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var apply = function () {
      var stored = localStorage.getItem("theme");
      var theme = stored === "light" || stored === "dark" ? stored : (mq.matches ? "dark" : "light");
      document.documentElement.setAttribute("data-theme", theme);
    };
    apply();
    mq.addEventListener("change", apply);
    window.addEventListener("storage", function (e) {
      if (e.key === "theme" || e.key === null) apply();
    });
    window.addEventListener("pageshow", apply);
  } catch (e) {
    document.documentElement.setAttribute("data-theme", "light");
  }
})();
`;

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Inventory",
  description: "Track SD cards across hubs",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // suppressHydrationWarning: the theme script sets data-theme on <html> before React loads, on purpose.
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <body>
        {/* First thing in <body>, not <head>: the Replit preview injects its own script into <head>, which
            made React think this one had changed. Still runs before anything in the page paints. */}
        <script suppressHydrationWarning dangerouslySetInnerHTML={{ __html: NO_FLASH_THEME_SCRIPT }} />
        <Suspense fallback={null}>
          <NavProgress />
        </Suspense>
        <DropdownCloser />
        {children}
        <HomeButton />
        <ThemeToggle />
        <SoundToggle />
      </body>
    </html>
  );
}