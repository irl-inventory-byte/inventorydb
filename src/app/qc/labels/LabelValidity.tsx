import { useState } from "react";
import { setLabelValidity } from "./actions";

export function LabelValidity({
  id,
  ic,
  value,
  editable,
  onSaved,
}: {
  id: string;
  ic: string;
  value: boolean | null;
  editable: boolean;
  onSaved: (value: boolean) => void;
}) {
  const [saving, setSaving] = useState<boolean | null>(null);
  const [error, setError] = useState("");

  async function review(next: boolean) {
    if (saving !== null || value === next) return;
    setSaving(next);
    setError("");
    try {
      const response = await setLabelValidity(id, next, value);
      if ("error" in response) setError(response.error);
      else onSaved(response.isValid);
    } catch {
      setError("Could not confirm the review. Refresh before retrying.");
    } finally {
      setSaving(null);
    }
  }

  if (!editable)
    return (
      <span className="qh-review-value" data-value={value}>
        {value === null ? "Not reviewed" : value ? "Valid" : "Invalid"}
      </span>
    );
  return (
    <span
      className="qh-validity"
      role="group"
      aria-label={`Label validity for IC-${ic}`}
      aria-busy={saving !== null}
    >
      {[true, false].map((choice) => (
        <button
          key={String(choice)}
          className="qh-btn"
          type="button"
          data-value={choice}
          aria-pressed={value === choice}
          disabled={saving !== null}
          onClick={() => review(choice)}
        >
          {saving === choice ? "Saving…" : choice ? "Valid" : "Invalid"}
        </button>
      ))}
      {error && (
        <span role="alert" className="err">
          {error}
        </span>
      )}
    </span>
  );
}
