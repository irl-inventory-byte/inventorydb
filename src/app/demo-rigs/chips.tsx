import { demoRigQcLabel } from "@/lib/labels";
import { LONG_HELD_DAYS } from "@/lib/rsm";

// Small coloured labels for the demo rig tables (same greens / ambers / reds as the rest of the app).
const CHIP: Record<string, { bg: string; fg: string }> = {
  green: { bg: "var(--ok-bg)", fg: "var(--ok-text)" },
  amber: { bg: "var(--warn-bg)", fg: "var(--warn-text)" },
  red: { bg: "var(--error-bg)", fg: "var(--error-text)" },
  grey: { bg: "var(--soft-bg)", fg: "var(--secondary)" },
};

export function Chip({ tone, children }: { tone: keyof typeof CHIP; children: React.ReactNode }) {
  const c = CHIP[tone];
  return (
    <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 999, fontSize: 12, fontWeight: 600, background: c.bg, color: c.fg }}>
      {children}
    </span>
  );
}

/** Days held: amber from LONG_HELD_DAYS, red from 40 days. */
export function Days({ days }: { days: number }) {
  if (days >= 40) return <Chip tone="red">{days}</Chip>;
  if (days >= LONG_HELD_DAYS) return <Chip tone="amber">{days}</Chip>;
  return <>{days}</>;
}

/** QC chip: green for QC passed / RTD, red for QC failed, amber otherwise. Same wording as the Excel. */
export function QcChip({ qc }: { qc: string }) {
  const tone = qc === "pass" || qc === "repaired" ? "green" : qc === "fail" ? "red" : "amber";
  return <Chip tone={tone}>{demoRigQcLabel(qc)}</Chip>;
}
