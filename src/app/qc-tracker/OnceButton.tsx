"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

/**
 * A submit button that greys out the moment it is pressed, so it can't be pressed twice while saving.
 * With `confirm`, it asks "Are you sure?" first. (Once saved, the step is stamped on the booking and the
 * button stays greyed out for everyone.)
 */
export default function OnceButton({ className, confirm, children }: { className?: string; confirm?: string; children: ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <button
      className={className}
      disabled={pending}
      aria-busy={pending}
      onClick={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      {pending ? "Saving…" : children}
    </button>
  );
}
