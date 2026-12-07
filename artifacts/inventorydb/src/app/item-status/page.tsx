import Link from "next/link";
import { ITEM_STATUS_ROLES, allowedTypes, itemType, storeForAll } from "@/lib/access";
import { requireRole } from "@/lib/authz";
import { STATUS_LABELS } from "@/lib/labels";
import { REPORT_TYPE_LABEL } from "@/lib/monthly-report";
import { STATUSES } from "@/lib/schema";
import { formatIst } from "@/lib/time";
import styles from "../admin/admin.module.css";

const num = (n: number) => n.toLocaleString("en-IN");

/**
 * ITEM STATUS (Admin, IM, Internal): how many items sit in each last status, all items together and
 * split by type, with Excel downloads of every item's last status (all types, or one type).
 */
export default async function ItemStatusPage() {
  const user = await requireRole(...ITEM_STATUS_ROLES);
  const types = allowedTypes(user.role);
  const items = await storeForAll(user.role).list("items");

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
      <div className={styles.pageHead}>
        <h1>Item status</h1>
      </div>
      <p className={styles.muted}>
        Last status of every item as of {formatIst(new Date().toISOString())}. {num(items.length)} items in all.
      </p>

      <section>
        <h2 style={{ fontSize: "1.05rem" }}>Download in Excel</h2>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          {/* Plain links (not next/link): the browser downloads the file. */}
          <a href="/api/inventory-status" download style={{ ...link, background: "var(--btn-bg)", color: "var(--btn-text)", borderColor: "transparent" }}>
            ⬇ All items ({num(items.length)})
          </a>
          {types.map((t) => (
            <a key={t} href={`/api/inventory-status?type=${t}`} download style={link}>
              ⬇ {REPORT_TYPE_LABEL[t] ?? t} ({num(typeTotal.get(t) ?? 0)})
            </a>
          ))}
        </div>
        <p className={styles.muted} style={{ marginTop: 8 }}>
          The All items file has a Summary sheet, an All items sheet, and one sheet for each type. Each row shows the
          item&apos;s last status, hub, city, who holds it, its last movement (from, to, date, recorded by) and details.
        </p>
      </section>

      <section style={{ overflowX: "auto" }}>
        <h2 style={{ fontSize: "1.05rem" }}>Items by last status</h2>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Last status</th>
              <th style={{ textAlign: "right" }}>All items</th>
              {types.map((t) => (
                <th key={t} style={{ textAlign: "right" }}>{REPORT_TYPE_LABEL[t] ?? t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {statuses.map((s) => (
              <tr key={s}>
                <td>{STATUS_LABELS[s as keyof typeof STATUS_LABELS] ?? s}</td>
                <td style={{ textAlign: "right", fontWeight: 600 }}>{num(rowTotal(s))}</td>
                {types.map((t) => (
                  <td key={t} style={{ textAlign: "right" }}>{num(count.get(s)?.get(t) ?? 0)}</td>
                ))}
              </tr>
            ))}
            <tr style={{ fontWeight: 700 }}>
              <td>Total</td>
              <td style={{ textAlign: "right" }}>{num(items.length)}</td>
              {types.map((t) => (
                <td key={t} style={{ textAlign: "right" }}>{num(typeTotal.get(t) ?? 0)}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </section>
    </main>
  );
}
