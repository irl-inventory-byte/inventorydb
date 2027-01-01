import { useEffect, useState } from "react";
import { lookupRigStatuses } from "./actions";

type Result = Awaited<ReturnType<typeof lookupRigStatuses>>;

// Keyed by the entered ICs so an old result disappears as soon as the input changes.
export function RigStatus({ numbers }: { numbers: string }) {
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await lookupRigStatuses(numbers.split(","));
        if (current) setResult(response);
      } catch {
        if (current)
          setResult({ error: "Unable to check the current rig status." });
      }
    }, 300);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [numbers, attempt]);

  return (
    <div
      className="qh-current"
      role="status"
      aria-live="polite"
      aria-busy={!result}
    >
      {!result ? (
        "Checking rig status…"
      ) : "error" in result ? (
        <div className="qh-current-row">
          <span className="err">{result.error}</span>
          <button
            type="button"
            className="qh-link"
            onClick={() => {
              setResult(null);
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          <b>Current status</b>
          <div className="qh-current-list">
            {result.missing.map((id) => (
              <div key={id} className="qh-current-row">
                <strong>{id}</strong>
                <span className="qh-state" data-state="missing">
                  Rig not found
                </span>
              </div>
            ))}
            {result.rigs.map((rig) => (
              <div key={rig.ic} className="qh-current-row">
                <strong>IC-{rig.ic}</strong>
                <span className="qh-state" data-state={rig.state}>
                  {rig.status}
                </span>
                <span className={`qh-badge ${rig.colorCycle}`}>
                  {rig.badge}
                </span>
                <span className="qh-current-city">{rig.city}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
