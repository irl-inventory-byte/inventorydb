import Link from "next/link";
import { ITEM_STATUS_ROLES, allowedTypes, itemType, storeForAll, typeParam } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { STATUS_LABELS, one } from "@/lib/labels";
import { REPORT_TYPE_LABEL } from "@/lib/monthly-report";
import { STATUSES } from "@/lib/schema";
import { formatIst } from "@/lib/time";
import styles from "../admin/admin.module.css";
import DownloadExcel from "./DownloadExcel";

const num = (n: number) => n.toLocaleString("en-IN");

/**
 * ITEM STATUS (Admin, IM, Internal): how many items sit in each last status. The type buttons switch
 * the summary on screen (All items, SD cards, Rigs, …); the separate Download button gets the Excel
 * of every item's last status for the view picked.
 */
export default async function ItemStatusPage({ searchParams }: PageProps<"/item-status">) {
  const user = await requireRole(...ITEM_STATUS_ROLES);
  const sp = await searchParams;
  const view = typeParam(one(sp.type), user.role);
  const allTypes = allowedTypes(user.role);
  const types = view ? [view] : allTypes;
  const store = storeForAll(user.role);
  const [{ items: allItems, hidden }, hubs] = await Promise.all([store.inventoryWithDemoCount(), store.list("hubs")]);
  const hiddenInView = !view || view === "rig" ? hidden : 0;
  const items = view ? allItems.filter((i) => itemType(i) === view) : allItems;

  // count[status][type]
  const count = new Map<string, Map<string, number>>();
  const typeTotal = new Map<string, number>();
  for (const i of items) {
    const t = itemType(i);
    const row = count.get(i.status) ?? new Map<string, number>();
    row.set(t, (row.get(t) ?? 0) + 1);
    count.set(i.status, row);
    typeTotal.set(t, (typeTotal.get(t) ?? 0) + 1);
  }
  // Known statuses in their usual order, then any unexpected ones; skip statuses nobody is in.
  const statuses = [...STATUSES, ...[...count.keys()].filter((s) => !(STATUSES as readonly string[]).includes(s))]
    .filter((s) => count.has(s));
  // Same counts per current city (the hub's city, or its name when blank).
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city ?? "").trim() || h.name.trim()]));
  const byCity = new Map<string, { total: number; by: Map<string, number> }>();
  for (const i of items) {
    const c = hubCity.get(i.current_hub) || i.current_hub || "No hub";
    const row = byCity.get(c) ?? { total: 0, by: new Map<string, number>() };
    row.total++;
    row.by.set(i.status, (row.by.get(i.status) ?? 0) + 1);
    byCity.set(c, row);
  }
  const cityRows = [...byCity.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  const rowTotal = (s: string) => [...(count.get(s)?.values() ?? [])].reduce((a, b) => a + b, 0);

  const link: React.CSSProperties = {
    display: "inline-block",
    padding: "8px 14px",
    border: "1px solid currentColor",
    borderRadius: 8,
    fontWeight: 600,
    textDecoration: "none",
  };

  return (
    <main className={styles.pageWide}>
      <p className={styles.back}>
        <Link href="/">← Home</Link>
      </p>
      <div className={styles.pageHead} style={{ flexWrap: "wrap" }}>
        <h1>Item status</h1>
        <Link style={link} href={view ? `/item-status/daily?type=${view}` : "/item-status/daily"}>Daily Summary</Link>
      </div>
      <p className={styles.muted}>
        Last status of every item as of {formatIst(new Date().toISOString())}. {num(items.length + hiddenInView)} items in all.
      </p>

      {/* View switch: shows the summary on this page (no download). */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
        {[{ key: "", label: "All items", n: allItems.length + hidden }, ...allTypes.map((t) => ({ key: t, label: REPORT_TYPE_LABEL[t] ?? t, n: allItems.filter((i) => itemType(i) === t).length + (t === "rig" ? hidden : 0) }))].map((b) => (
          <Link
            key={b.key || "all"}
            href={b.key ? `/item-status?type=${b.key}` : "/item-status"}
            style={b.key === view ? { ...link, background: "var(--btn-bg)", color: "var(--btn-text)", borderColor: "transparent" } : link}
          >
            {b.label} ({num(b.n)})
          </Link>
        ))}
      </div>

      {/* Separate download of what is shown. Plain link (not next/link): the browser downloads the file. */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <DownloadExcel
          href={view ? `/api/inventory-status?type=${view}` : "/api/inventory-status"}
          label={`Download ${view ? REPORT_TYPE_LABEL[view] ?? view : "all items"} in Excel`}
          style={{ ...link, borderStyle: "dashed" }}
        />
        <span className={styles.muted}>
          {view
            ? "Summary sheet and one row per item with its last status, hub, holder and last movement."
            : "Summary, All items, and one sheet per type, with each item's last status, hub, holder and last movement."}
        </span>
      </div>

      <section style={{ overflowX: "auto" }}>
        <h2 style={{ fontSize: "1.05rem" }}>{view ? `${REPORT_TYPE_LABEL[view] ?? view} by last status` : "Items by last status"}</h2>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Last status</th>
              {!view && <th style={{ textAlign: "right" }}>All items</th>}
              {types.map((t) => (
                <th key={t} style={{ textAlign: "right" }}>{REPORT_TYPE_LABEL[t] ?? t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {statuses.map((s) => (
              <tr key={s}>
                <td>{STATUS_LABELS[s as keyof typeof STATUS_LABELS] ?? s}</td>
                {!view && <td style={{ textAlign: "right", fontWeight: 600 }}>{num(rowTotal(s))}</td>}
                {types.map((t) => (
                  <td key={t} style={{ textAlign: "right" }}>{num(count.get(s)?.get(t) ?? 0)}</td>
                ))}
              </tr>
            ))}
            {hiddenInView > 0 && (
              <tr>
                <td>Demo rigs (count only)</td>
                {!view && <td style={{ textAlign: "right", fontWeight: 600 }}>{num(hiddenInView)}</td>}
                {types.map((t) => (
                  <td key={t} style={{ textAlign: "right" }}>{t === "rig" ? num(hiddenInView) : "0"}</td>
                ))}
              </tr>
            )}
            <tr style={{ fontWeight: 700 }}>
              <td>Total</td>
              {!view && <td style={{ textAlign: "right" }}>{num(items.length + hiddenInView)}</td>}
              {types.map((t) => (
                <td key={t} style={{ textAlign: "right" }}>{num((typeTotal.get(t) ?? 0) + (t === "rig" ? hiddenInView : 0))}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </section>

      {hiddenInView > 0 && (
        <p className={styles.muted}>Demo rigs are included in totals only, not in city or individual item details.</p>
      )}
      <section style={{ overflowX: "auto" }}>
        <h2 style={{ fontSize: "1.05rem" }}>By current city</h2>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>City</th>
              <th style={{ textAlign: "right" }}>Items</th>
              {statuses.map((s) => (
                <th key={s} style={{ textAlign: "right" }}>{STATUS_LABELS[s as keyof typeof STATUS_LABELS] ?? s}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cityRows.map(([c, row]) => (
              <tr key={c}>
                <td>{c}</td>
                <td style={{ textAlign: "right", fontWeight: 600 }}>{num(row.total)}</td>
                {statuses.map((s) => (
                  <td key={s} style={{ textAlign: "right" }}>{row.by.get(s) ? num(row.by.get(s)!) : "–"}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
