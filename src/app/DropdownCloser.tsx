"use client";

import { useEffect } from "react";

/**
 * Closes any open pop-up dropdown when the user clicks or taps anywhere outside it, or presses Escape.
 * Pop-up dropdowns are native <details> elements with a `name` (e.g. the KPI city lists, filter
 * multi-selects) or a `data-dropdown` attribute. Plain expandable sections (no name) are left alone.
 */
const DROPDOWNS = "details[open][name], details[open][data-dropdown]";

export default function DropdownCloser() {
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      document.querySelectorAll<HTMLDetailsElement>(DROPDOWNS).forEach((d) => {
        if (!target || !d.contains(target)) d.open = false;
      });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      document.querySelectorAll<HTMLDetailsElement>(DROPDOWNS).forEach((d) => {
        d.open = false;
      });
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  return null;
}
