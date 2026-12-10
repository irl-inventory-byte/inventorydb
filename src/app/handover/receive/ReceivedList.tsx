import Link from "next/link";
import { getStore } from "@/lib/store";
import styles from "../../admin/admin.module.css";

/** After a receive: each item just received, who it came from and who has it now, plus the receipt link. */
export default async function ReceivedList({ batch }: { batch: string }) {
  const events = (await getStore().events({ batchIds: [batch], actions: ["receive"] })).slice(0, 500);
  if (!events.length) return null;
  return (
    <div style={{ margin: "8px 0 16px", overflowX: "auto" }}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Item</th>
            <th>From</th>
            <th>To</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={String(e.event_id)}>
              <td>
                <Link href={`/inventory/${encodeURIComponent(String(e.item_id))}`}>{String(e.item_id)}</Link>
              </td>
              <td>{String(e.from_person ?? "") || "—"}</td>
              <td>{String(e.to_person ?? "") || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ marginTop: 6 }}>
        <Link href={`/handover/receipt/${encodeURIComponent(batch)}`}>View receipt</Link>
      </p>
    </div>
  );
}
