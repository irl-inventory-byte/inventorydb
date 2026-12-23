import type { CSSProperties } from "react";

/**
 * Christmas theme on the home page (user 2026-12-23): green and copper colours, ornaments, a snowy town along the bottom, falling snow, Santa hat on the logo (user chose this over the earlier deep red, same day);
 * the layout stays exactly the same. On until the user asks for it off: then set this to false.
 */
export const CHRISTMAS_THEME = true;

/** Colour variables for the page root (inline, so they beat the light/dark theme rules). */
export const XMAS_VARS = {
  colorScheme: "dark",
  "--page": "#23463a",
  "--surface-1": "rgba(16, 38, 30, 0.72)",
  "--text-primary": "#f6ebdf",
  "--text-secondary": "#c4d6cb",
  "--text-muted": "#a9c0b3",
  "--grid": "rgba(255, 255, 255, 0.12)",
  "--border": "rgba(255, 255, 255, 0.22)",
} as CSSProperties;
