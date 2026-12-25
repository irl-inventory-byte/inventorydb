import Link from "next/link";
import { notFound } from "next/navigation";
import { parseAttributes } from "@/lib/attributes";
import { requireRole } from "@/lib/authz";
import { HARDWARE_ROLES, QC_ROLES, itemType, storeForAll } from "@/lib/access";
import { ITEM_TYPE_LABELS, QC_LABELS, STATUS_LABELS, one } from "@/lib/labels";
import type { HardwareUpdate, QcCheck } from "@/lib/schema";
import { formatIst } from "@/lib/time";
import styles from "../../admin/admin.module.css";
import { applyCorrection } from "../actions";
import CorrectionPanel from "../CorrectionPanel";
import RigChecks from "./RigChecks";

type InventoryItemPageProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ItemPage({ params, searchParams }: InventoryItemPageProps) {
  const user = await requireRole();
  const { id } = await params;
  const sp = (await searchParams) ?? {};
  // Only items of a type this login may see; anything else is "not found".
  const store = storeForAll(user.role);
  // store.getItem() is an exact, case-sensitive match on item_id — which 404s on a perfectly real item
  // whenever the id in the URL doesn't match byte-for-byte: different letter case, stray leading/trailing
  // whitespace, or the browser/another page encoding a space or special character differently than this
  // route decodes it. decodeURIComponent is tried too, since an id with a space or "-" sometimes arrives
  // double-encoded from a Link built with a template string instead of encodeURIComponent. Falls back to
  // a normalized match across every item (case-insensitive, trimmed, runs of whitespace collapsed to one
  // space, and look-alike dash characters — en dash "–", em dash "—", minus sign "−" — folded to a plain
  // hyphen) before finally giving up with notFound(). Power Bank Asset Tags ("Power Bank - 20") are the
  // main reason this needs to be this tolerant: that text is free-typed at creation time, so a stray
  // double space or a dash typed/pasted as something other than "-" produces an item_id that LOOKS
  // identical in every list and table but will never match a byte-for-byte comparison.
  const normalize = (s: string) =>
    s
      .trim()
      .toUpperCase()
      .replace(/[‒–—−]/g, "-") // en dash, em dash, figure dash, minus sign → "-"
      .replace(/\s+/g, " "); // any run of whitespace (incl. non-breaking space) → one plain space
  // The id as it was actually typed/clicked, decoded once, normalized once — computed up front (not only
  // inside the "not found yet" branch below) because the type-hint correction further down needs the
  // *searched-for* id, not whatever id the wrong match happens to carry.
  let decoded = id;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    // Not valid percent-encoding — fall through and use the raw id as-is below.
  }
  const wantedId = normalize(decoded);

  let item = await store.getItem(id);
  if (!item) {
    const items = await store.list("items");
    item = items.find((i) => normalize(i.item_id) === wantedId);
  }
  // Two different items (e.g. an SD card and a power bank) can end up with the same item_id text —
  // usually an old SD card code re-typed as a power bank's Asset Tag. getItem()/the fallback above just
  // return whichever one happens to come first in the list, which could be the wrong type entirely (a
  // power bank link opening an SD card's "IC-…" history instead). The list page already knows each row's
  // real type when it builds the link, so it passes it along as ?type=; when that hint is present and the
  // item we found doesn't match it, look for another item with the id actually being searched for
  // (wantedId — NOT the wrong item's own item_id, which is a different string entirely) that does match.
  const typeHint = one(sp.type);
  if (item && typeHint && itemType(item) !== typeHint) {
    const items = await store.list("items");
    const match = items.find((i) => normalize(i.item_id) === wantedId && itemType(i) === typeHint);
    if (match) item = match;
  }
  if (!item) notFound();
  const isRig = itemType(item) === "rig";
  const isMobile = itemType(item) === "mobile";
  const isPowerBank = itemType(item) === "power_bank";

  const [hubs, people, history, hardware, qc, audits] = await Promise.all([
    store.list("hubs"),
    store.list("people"),
    store.getHistory(item.item_id), // the resolved item's real id, not the raw URL param — see the tolerant lookup above
    isRig ? store.list("hardware_updates") : Promise.resolve([] as HardwareUpdate[]),
    isRig ? store.list("qc_checks") : Promise.resolve([] as QcCheck[]),
    store.list("audits"),
  ]);
  const hardwareUpdates = hardware.filter((h) => h.item_id === item.item_id);
  const qcChecks = qc.filter((c) => c.item_id === item.item_id);
  const auditRows = audits.filter((a) => a.item_id === item.item_id);
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const personName = new Map(people.map((p) => [p.person_id, p.name]));
  // City/Hub Audit confirmations merged into History as their own kind of row (no status change).
  type HistoryRow = {
    key: string;
    when: string;
    action: string;
    from: string;
    to: string;
    hub: string;
    status: string;
    by: string;
    note: string;
  };
  // A receive right after a send to an IFO (Traveling) came from that IFO. Older receives named the original
  // sender instead, so show the IFO for those too (user, 2026-12-17).
  const byTime = [...history].sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
  const viaIfo = new Map<string, string>();
  for (let i = 1; i < byTime.length; i++) {
    const prev = byTime[i - 1], e = byTime[i];
    if (e.action === "receive" && prev.status_after === "traveling" && prev.to_person) viaIfo.set(e.event_id, prev.to_person);
  }
  const historyRows: HistoryRow[] = [
    ...history.map((e) => ({
      key: e.event_id,
      when: e.occurred_at,
      action: e.action,
      from: viaIfo.get(e.event_id) ?? personName.get(e.from_person) ?? (e.from_person || "—"),
      to: personName.get(e.to_person) ?? (e.to_person || "—"),
      hub: hubName.get(e.hub) ?? e.hub,
      status: STATUS_LABELS[e.status_after] ?? e.status_after,
      by: e.recorded_by,
      note: e.note,
    })),
    ...auditRows.map((a) => ({
      key: a.audit_id,
      when: a.audited_at,
      action: "audited",
      from: "—",
      to: "—",
      hub: hubName.get(item.current_hub) ?? item.current_hub,
      status: STATUS_LABELS[item.status] ?? item.status,
      by: a.audited_by_name || a.audited_by,
      note: "Confirmed present during a City / Hub Audit.",
    })),
  ].sort((a, b) => Date.parse(a.when || "0") - Date.parse(b.when || "0"));
  const latestQc = qcChecks.at(-1);
  const attrs = parseAttributes(item.attributes);
  // History sort order: newest first by default; ?sort=asc switches to oldest first.
  const sortAsc = one(sp.sort) === "asc";
  const sortedHistory = sortAsc ? historyRows : [...historyRows].reverse();
  const sortHref = (asc: boolean) => `?${new URLSearchParams({ ...(asc && { sort: "asc" }) })}`;
  const sortChip = (on: boolean) => ({
    padding: "5px 12px",
    borderRadius: 999,
    border: "1px solid var(--edge)",
    background: on ? "var(--btn-bg)" : "var(--background)",
    color: on ? "var(--btn-text)" : "var(--secondary)",
    textDecoration: "none",
    fontWeight: on ? 700 : 500,
    fontSize: "0.82rem",
  });

  return (
    <main className={styles.pageWide}>
      <p className={styles.back}>
        <Link href={isMobile ? "/inventory?type=mobile" : isPowerBank ? "/inventory?type=power_bank" : "/inventory"}>
          ← Inventory
        </Link>
      </p>
      <h1>{item.item_id}</h1>
      {one(sp.done) && <p className={styles.ok}>Saved.</p>}
      {isRig && (
        <p className={styles.muted}>
          Rig · QC status:{" "}
          <strong>{latestQc ? QC_LABELS[latestQc.qc_status] ?? latestQc.qc_status : "No QC yet"}</strong>
        </p>
      )}
      {one(sp.error) && <p className={styles.error}>{one(sp.error)}</p>}

      <dl className={styles.facts}>
        <dt>Status</dt>
        <dd>{STATUS_LABELS[item.status] ?? item.status}</dd>
        <dt>Current hub</dt>
        <dd>{hubName.get(item.current_hub) ?? item.current_hub}</dd>
        <dt>Holder</dt>
        <dd>{personName.get(item.current_holder) ?? (item.current_holder || "—")}</dd>
        <dt>Home hub</dt>
        <dd>{hubName.get(item.home_hub) ?? item.home_hub}</dd>
        {!isMobile && !isPowerBank && (
          <>
            <dt>Prism no.</dt>
            <dd>{item.prism_no || "—"}</dd>
          </>
        )}
        {isMobile && (
          <>
            <dt>IMEI</dt>
            <dd>{item.item_id}</dd>
            <dt>Cost</dt>
            <dd>{item.price ? `₹${Number(item.price).toLocaleString("en-IN")}` : "—"}</dd>
          </>
        )}
        {isPowerBank && (
          <>
            <dt>Asset Tag</dt>
            <dd>{item.item_id}</dd>
            <dt>Price / Penalty</dt>
            <dd>{item.price ? `₹${Number(item.price).toLocaleString("en-IN")}` : "—"}</dd>
          </>
        )}
        <dt>{isMobile ? "Manufacturer" : "Brand"}</dt>
        <dd>{item.brand || "—"}</dd>
        <dt>Model</dt>
        <dd>{item.model || "—"}</dd>
        <dt>Type</dt>
        <dd>{ITEM_TYPE_LABELS[itemType(item)]}</dd>
        {typeof attrs === "string" ? (
          <>
            <dt>Details</dt>
            <dd>{attrs}</dd>
          </>
        ) : (
          attrs.map(([k, v]) => (
            <div key={k} className={styles.factRow}>
              <dt>{(k.charAt(0).toUpperCase() + k.slice(1)).replaceAll("_", " ")}</dt>
              <dd>{v}</dd>
            </div>
          ))
        )}
      </dl>

      {user.role === "admin" && (
        <form action={applyCorrection} className={styles.list}>
          <input type="hidden" name="back" value={`/inventory/${item.item_id}`} />
          <input type="hidden" name="ids" value={item.item_id} />
          <CorrectionPanel hubs={hubs} people={people} showScan={false} />
        </form>
      )}

      {isRig && (
        <RigChecks
          itemId={item.item_id}
          hardwareUpdates={hardwareUpdates}
          qcChecks={qcChecks}
          canHardware={HARDWARE_ROLES.includes(user.role)}
          canRetire={
            HARDWARE_ROLES.includes(user.role) &&
            item.status !== "retired" &&
            // Hardware itself may only declare dead a rig that's actually with the hardware team;
            // Admin/IM can declare any non-retired rig dead no matter where it currently is.
            (user.role !== "hardware" || item.status === "with_hardware")
          }
          canQc={QC_ROLES.includes(user.role)}
        />
      )}

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <h2 style={{ margin: 0 }}>History</h2>
        {historyRows.length > 1 && (
          <nav aria-label="Sort history" style={{ display: "flex", gap: 6 }}>
            <Link href={sortHref(false)} aria-current={!sortAsc ? "true" : undefined} style={sortChip(!sortAsc)}>
              Newest first
            </Link>
            <Link href={sortHref(true)} aria-current={sortAsc ? "true" : undefined} style={sortChip(sortAsc)}>
              Oldest first
            </Link>
          </nav>
        )}
      </div>
      {historyRows.length === 0 ? (
        <p className={styles.muted}>No events yet. History starts with the first handover, correction or audit.</p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>When</th>
              <th>Action</th>
              <th>From → To</th>
              <th>Hub</th>
              <th>Status</th>
              <th>By</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {sortedHistory.map((r) => (
              <tr key={r.key}>
                <td>{formatIst(r.when)} IST</td>
                <td>{r.action}</td>
                <td>
                  {r.from} → {r.to}
                </td>
                <td>{r.hub}</td>
                <td>{r.status}</td>
                <td>{r.by}</td>
                <td>{r.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}