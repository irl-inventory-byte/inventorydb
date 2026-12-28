import { ITEM_TYPE_LABELS } from "@/lib/labels";
import type { HeldAccessory } from "@/lib/qc-return";

export default function HeldAccessories({ name, items }: { name: string; items?: HeldAccessory[] }) {
  if (!items?.length) return null;
  return (
    <p role="note" style={{ background: "var(--warn-bg)", color: "var(--warn-text)", padding: "8px 12px", borderRadius: 8, overflowWrap: "anywhere" }}>
      <strong>Still with {name} after rig pullback:</strong>{" "}
      {items.map(({ id, type }) => `${ITEM_TYPE_LABELS[type] ?? type} ${id}`).join(", ")}.
      {" "}Check before issuing more kit. These items aren’t included in the replacement.
    </p>
  );
}
