import Link from "next/link";
import { storeFor } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import styles from "../../admin/admin.module.css";
import BackLink from "../../BackLink";
import RetireRigsScan from "./RetireRigsScan";
import { formatIst, timeOf } from "@/lib/time";

/**
 * DEAD RIGS: bulk version of the "Declare dead / Retire" button on a single rig's own page
 * (inventory/[id]/RigChecks.tsx). Admin, IM and the Hardware team scan/paste several rig codes at
 * once instead of opening each rig individually — same underlying rule (retireRigsBulk in
 * ../../inventory/rig-actions.ts): Admin/IM can declare any rig dead from anywhere (with an FO, in
 * stock, in transit — any status except already-retired), no location restriction. A Hardware login
 * stays restricted to a rig currently "with_hardware" and checked out to them personally.
 */
export default async function RetireRigsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole("admin", "im", "hardware");
  const sp = await searchParams;
  const error = one(sp.error);
  const retired = Number(one(sp.retired) || "0");
  const skipped = Number(one(sp.skipped) || "0");
  const missing = Number(one(sp.missing) || "0");

  const store = storeFor(user.role, "rig");
  const [rigs, hubs] = await Promise.all([store.list("items"), store.list("hubs")]);
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));

  // What this login may actually retire here, same restriction retireRigsBulk() itself enforces:
  // Admin/IM can declare any non-retired rig dead regardless of status or location; a Hardware login
  // only sees (and can retire) rigs currently with_hardware AND checked out to them personally.
  const eligible =
    user.role === "hardware"
      ? rigs.filter((r) => r.status === "with_hardware" && (!user.personId || r.current_holder === user.personId))
      : rigs.filter((r) => r.status !== "retired");

  // Every rig already retired (user 2026-12-23: the dashboard's "Dead / Retired" tile must show them), newest
  // first, with when, who and why from each rig's retire event.
  const retiredRigs = rigs.filter((r) => r.status === "retired");
  const retiredIds = retiredRigs.map((r) => r.item_id);
  const retireEvent = retiredIds.length
    ? await store.latestPerItem({ itemIds: retiredIds, statuses: ["retired"] }, { by: "seq", itemIds: retiredIds })
    : new Map();
  const retiredRows = retiredRigs
    .map((r) => {
      const e = retireEvent.get(r.item_id);
      return {
        id: r.item_id,
        at: String(e?.occurred_at ?? ""),
        by: String(e?.recorded_by ?? ""),
        why: String(e?.note ?? "").replace(/^Declared dead:\s*/, ""),
        hub: hubName.get(r.current_hub) ?? r.current_hub,
      };
    })
    .sort((a, b) => (timeOf(b.at) || 0) - (timeOf(a.at) || 0));

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Dead rigs</h1>
      <p className={styles.muted}>
        Scan or paste the codes of rigs that are beyond repair.{" "}
        {user.role === "hardware"
          ? "Only a rig currently with the hardware team, and checked out to you, can be retired this way."
          : "Any rig not already retired can be declared dead here, wherever it currently is — with an FO, in stock, in transit, anywhere."}
      </p>

      {error && <p className={styles.error} role="alert">{error}</p>}
      {retired > 0 && (
        <p className={styles.ok} role="status">
          Retired {retired} rig{retired === 1 ? "" : "s"}.
          {skipped > 0 && ` ${skipped} skipped (not eligible).`}
          {missing > 0 && ` ${missing} not found.`}
        </p>
      )}

      <RetireRigsScan rigs={eligible.map((r) => ({ id: r.item_id, hub: hubName.get(r.current_hub) ?? r.current_hub }))} />

      <h2 id="retired" style={{ marginTop: 28, scrollMarginTop: 16 }}>
        Retired rigs ({retiredRows.length})
      </h2>
      {retiredRows.length === 0 ? (
        <p className={styles.muted}>No rig has been retired yet.</p>
      ) : (
        <div style={{ maxHeight: 520, overflow: "auto" }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Rig</th>
                <th>Retired on</th>
                <th>Retired by</th>
                <th>Reason</th>
                <th>Last hub</th>
              </tr>
            </thead>
            <tbody>
              {retiredRows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/inventory/${encodeURIComponent(r.id)}?type=rig`}>{r.id}</Link>
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>{r.at ? formatIst(r.at) : "–"}</td>
                  <td>{r.by || "–"}</td>
                  <td>{r.why || "–"}</td>
                  <td>{r.hub || "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

    </main>
  );
}