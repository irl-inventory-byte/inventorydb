"use client";

import { useFormStatus } from "react-dom";

/** A submit button that shows "Uploading…" and can't be pressed twice while the form is sent. */
export default function SubmitButton({ className, label }: { className: string; label: string }) {
  const { pending } = useFormStatus();
  return (
    <button className={className} type="submit" disabled={pending}>
      {pending ? "Uploading…" : label}
    </button>
  );
}
