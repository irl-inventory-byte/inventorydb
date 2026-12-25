import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import { storeFor } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { STATUS_LABELS, one } from "@/lib/labels";
import type { HardwareUpdate, QcCheck } from "@/lib/schema";
import { RIG_STATES, RIG_STATE_LABELS, rigCondition, rigState, type RigState } from "@/lib/rig-state";
import { formatIst } from "@/lib/time";
import styles from "../admin/admin.module.css";
import BackLink from "../BackLink";

const QC_COLOR: Record<string, string> = {
  pass: "var(--ok-text)",
  fail: "var(--error-text)",
  qc_pending: "var(--warn-text)",
  repaired: "var(--ok-text)",
};

const FILTERS: [string, string][] = [
  ["", "All rigs"],
  ["qc_pending", "QC pending"],
  ["pass", "Pass"],
  ["fail", "Fail"],
  ["repaired", "Repaired"],
];

/**
 * RIG CHECKS: every rig with its latest QC result and hardware update.
 * Admin, IM, Hardware team and QC team. Open a rig to add an update or QC result.
 */
export default async function RigsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole("admin", "im", "hardware", "qc");
  const sp = await searchParams;
  const qcFilter = one(sp.qc);
  // ?ready=1: in stock and QC passed or repaired (the dashboard's "Ready for field" tile).
  const readyOnly = one(sp.ready) === "1";
  // ?state=…: one rig state from the dashboard tiles (In stock, QC pending, RTD, …).
  const stateFilter = (RIG_STATES as readonly string[]).includes(one(sp.state)) ? (one(sp.state) as RigState) : "";
  // ?rtdpending=1: within state=rtd, only the ones still on their way to the IM (status "pending"),
  // not the ones already received (status "in_stock") — the dashboard's "RTD pending (to IM)" tile.
  const rtdPendingOnly = one(sp.rtdpending) === "1";
  // ?hwpending=1: sent to hardware, not received by them yet — the dashboard's "Hardware to receive" tile.
  const hwPendingOnly = one(sp.hwpending) === "1";
  const q = one(sp.q).trim().toLowerCase();
  // ?from=/?to=: filter by the rig's Last QC date (YYYY-MM-DD, inclusive both ends). A rig with no QC
  // yet is excluded once either bound is set — there's no QC date to compare, so "no match" is correct,
  // not a bug.
  const fromDate = one(sp.from).trim();
  const toDate = one(sp.to).trim();
  // ?hwfrom=/?hwto=: same, by the date of the rig's latest hardware update.
  const hwFrom = one(sp.hwfrom).trim();
  const hwTo = one(sp.hwto).trim();

  const store = storeFor(user.role, "rig");
  const [rigs, hubs, people, qcChecks, hardware] = await Promise.all([
    store.list("items"),
    store.list("hubs"),
    store.list("people"),
    store.list("qc_checks"),
    store.list("hardware_updates"),
  ]);

  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const personName = new Map(people.map((p) => [p.person_id, p.name]));

  // Rows are stored oldest first, so the last one per rig is the latest.
  const latestQc = new Map<string, QcCheck>();
  for (const c of qcChecks) latestQc.set(c.item_id, c);
  const latestHw = new Map<string, HardwareUpdate>();
  for (const h of hardware) latestHw.set(h.item_id, h);

  const counts = { qc_pending: 0, pass: 0, fail: 0, repaired: 0 } as Record<string, number>;
  for (const r of rigs) {
    const st = latestQc.get(r.item_id)?.qc_status ?? "qc_pending";
    counts[st] = (counts[st] ?? 0) + 1;
  }

  const shown = rigs
    .filter((r) => !qcFilter || (latestQc.get(r.item_id)?.qc_status ?? "qc_pending") === qcFilter)
    .filter((r) => !stateFilter || rigState(r.status, latestQc.get(r.item_id)?.qc_status) === stateFilter)
    .filter((r) => !rtdPendingOnly || r.status === "pending")
    .filter((r) => !hwPendingOnly || r.status === "pending_hardware")
    .filter((r) => !readyOnly || (r.status === "in_stock" && rigCondition(r.status, latestQc.get(r.item_id)?.qc_status).ready))
    .filter(
      (r) =>
        !q ||
        [r.item_id, r.prism_no, r.brand, r.model].some((v) => (v ?? "").toLowerCase().includes(q))
    )
    .filter((r) => {
      if (!fromDate && !toDate) return true;
      const qcAt = latestQc.get(r.item_id)?.recorded_at;
      if (!qcAt) return false;
      const day = qcAt.slice(0, 10); // recorded_at is an ISO timestamp; compare by its date part
      return (!fromDate || day >= fromDate) && (!toDate || day <= toDate);
    })
    .filter((r) => {
      if (!hwFrom && !hwTo) return true;
      const hwAt = latestHw.get(r.item_id)?.recorded_at;
      if (!hwAt) return false;
      const day = hwAt.slice(0, 10); // IST timestamp; compare by its date part
      return (!hwFrom || day >= hwFrom) && (!hwTo || day <= hwTo);
    })
    .sort((a, b) => a.item_id.localeCompare(b.item_id));

  const link = (qc: string) => {
    const params = new URLSearchParams({
      ...(qc && { qc }),
      ...(q && { q }),
      ...(fromDate && { from: fromDate }),
      ...(toDate && { to: toDate }),
      ...(hwFrom && { hwfrom: hwFrom }),
      ...(hwTo && { hwto: hwTo }),
    });
    const s = params.toString();
    return s ? `/rigs?${s}` : "/rigs";
  };
  const clearDateHref = (() => {
    const params = new URLSearchParams({
      ...(qcFilter && { qc: qcFilter }),
      ...(stateFilter && { state: stateFilter }),
      ...(q && { q }),
    });
    const s = params.toString();
    return s ? `/rigs?${s}` : "/rigs";
  })();

  return (
    <main className={styles.pageWide}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Rig checks</h1>
      <p className={styles.row} style={{ marginTop: 0 }}>
        <Link href="/rigs/retire">Dead rigs →</Link>
      </p>
      <p className={styles.muted}>
        {rigs.length} rigs · {counts.qc_pending ?? 0} QC pending · {counts.pass ?? 0} pass · {counts.fail ?? 0} fail · {counts.repaired ?? 0} repaired.
        Open a rig to add a hardware update or QC result.
        {stateFilter && (
          <>
            {" "}
            <strong>Showing only: {RIG_STATE_LABELS[stateFilter]}.</strong> <Link href="/rigs">Show all</Link>
          </>
        )}
        {(stateFilter === "qc_fail" || qcFilter === "fail") && user.role === "qc" && (
          <>
            {" "}
            <Link href="/qc/handover" style={{ fontWeight: 700 }}>
              Handover to hardware →
            </Link>
          </>
        )}
        {readyOnly && (
          <>
            {" "}
            <strong>Showing only rigs ready for the field.</strong> <Link href="/rigs">Show all</Link>
          </>
        )}
        {(fromDate || toDate) && (
          <>
            {" "}
            <strong>
              Last QC {fromDate && toDate ? `between ${fromDate} and ${toDate}` : fromDate ? `from ${fromDate}` : `up to ${toDate}`}.
            </strong>{" "}
            <Link href={clearDateHref}>Clear date filter</Link>
          </>
        )}
        {(hwFrom || hwTo) && !(fromDate || toDate) && (
          <>
            {" "}
            <Link href={clearDateHref}>Clear date filter</Link>
          </>
        )}
        {(hwFrom || hwTo) && (
          <>
            {" "}
            <strong>
              Latest hardware update {hwFrom && hwTo ? `between ${hwFrom} and ${hwTo}` : hwFrom ? `from ${hwFrom}` : `up to ${hwTo}`}.
            </strong>
          </>
        )}
      </p>

      <nav aria-label="QC filter" style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "12px 0" }}>
        {FILTERS.map(([value, label]) => (
          <Link
            key={value || "all"}
            href={link(value)}
            aria-current={qcFilter === value ? "page" : undefined}
            style={{
              padding: "8px 16px",
              minHeight: 40,
              display: "inline-flex",
              alignItems: "center",
              borderRadius: 999,
              border: "1px solid currentColor",
              textDecoration: "none",
              fontWeight: qcFilter === value ? 700 : 400,
              opacity: qcFilter === value ? 1 : 0.7,
            }}
          >
            {label}
            {value ? ` (${counts[value] ?? 0})` : ` (${rigs.length})`}
          </Link>
        ))}
      </nav>

      <FilterForm className={styles.row} style={{ flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {qcFilter && <input type="hidden" name="qc" value={qcFilter} />}
        {stateFilter && <input type="hidden" name="state" value={stateFilter} />}
        <input name="q" defaultValue={one(sp.q)} placeholder="Search rig ID, prism no., brand or model" aria-label="Search rigs" />
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem" }}>
          Last QC from
          <input type="date" name="from" defaultValue={fromDate} aria-label="Last QC from date" />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem" }}>
          to
          <input type="date" name="to" defaultValue={toDate} aria-label="Last QC to date" />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem" }}>
          Hardware update from
          <input type="date" name="hwfrom" defaultValue={hwFrom} aria-label="Latest hardware update from date" />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem" }}>
          to
          <input type="date" name="hwto" defaultValue={hwTo} aria-label="Latest hardware update to date" />
        </label>
        <button type="submit">Search</button>
      </FilterForm>

      {shown.length === 0 ? (
        <p className={styles.muted}>No rigs match.</p>
      ) : (
        <div role="region" aria-label="Rigs" tabIndex={0} style={{ overflowX: "auto" }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Rig</th>
                <th>Brand / Model</th>
                <th>Status</th>
                <th>Where</th>
                <th>QC</th>
                <th>Last QC</th>
                <th>Latest hardware update</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const qc = latestQc.get(r.item_id);
                const hw = latestHw.get(r.item_id);
                const qcStatus = qc?.qc_status ?? "qc_pending";
                return (
                  <tr key={r.item_id}>
                    <td>
                      <Link href={`/inventory/${encodeURIComponent(r.item_id)}`}>{r.item_id}</Link>
                    </td>
                    <td>{[r.brand, r.model].filter(Boolean).join(" ") || "—"}</td>
                    <td>
                      {rigState(r.status, qcStatus) === "other"
                        ? (STATUS_LABELS[r.status] ?? r.status)
                        : RIG_STATE_LABELS[rigState(r.status, qcStatus)]}
                    </td>
                    <td>
                      {personName.get(r.current_holder) ?? hubName.get(r.current_hub) ?? (r.current_hub || "—")}
                    </td>
                    <td style={{ color: QC_COLOR[qcStatus], fontWeight: 600 }}>{rigCondition(r.status, qcStatus).label}</td>
                    <td>
                      {qc ? (
                        <>
                          {formatIst(qc.recorded_at)}
                          {qc.comment ? ` · ${qc.comment}` : ""}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {hw ? (
                        <>
                          {formatIst(hw.recorded_at)} · {[hw.update_type, hw.comment].filter(Boolean).join(": ")}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}