"use client";

import type { ReactNode } from "react";

/**
 * A submit button that asks "Are you sure?" first. With `rigsFrom`, it only asks when the form's
 * "Number of rigs" differs from that number (an edit that would clear QC's work).
 */
export default function ConfirmButton({ message, className, rigsFrom, children }: {
  message: string; className?: string; rigsFrom?: number; children: ReactNode;
}) {
  return (
    <button
      className={className}
      onClick={(e) => {
        if (rigsFrom !== undefined) {
          const rigs = e.currentTarget.form?.querySelector<HTMLInputElement>('input[name="rigs"]');
          if (!rigs || Number(rigs.value) === rigsFrom) return;
        }
        if (!window.confirm(message)) e.preventDefault();
      }}
    >
      {children}
    </button>
  );
}
