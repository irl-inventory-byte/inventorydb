import Link from "next/link";
import { redirect } from "next/navigation";
import { storeForAll } from "@/lib/access";
import { isDatabaseMoveOwner, requireRole } from "@/lib/authz";
import { ITEM_TYPE_LABELS, STATUS_LABELS, one } from "@/lib/labels";
import type { Status } from "@/lib/schema";
import { eventTime, formatIst } from "@/lib/time";
import styles from "../admin/admin.module.css";
import BackLink from "../BackLink";

/**
 * BACK FROM RETIRED (user 2026-12-23, only mjoshi@ailabs.instawork.com): every item that was retired at some point
 * (any event that left it "Retired") and is not retired now — back in stock, with an FO / IFO, in transit, etc.
 * Shows when and why it was retired, when it came back and by whom, and where it is now.
 */
export default async function BackFromRetiredPage({ searchParams }: PageProps<"/back-from-retired">) {
  const user = await requireRole("admin");
  if (!isDatabaseMoveOwner(user.email)) redirect("/?denied=1");
  const sp = await searchParams;
  const typeFilter = one(sp.type);
  const statusFilter = one(sp.status);

  const store = storeForAll(user.role);
  const [items, people, hubs] = await Promise.all([store.list("items"), store.list("people"), store.list("hubs")]);
  // Each item's newest event that left it retired (status index; retired events are few).
  const retireEvents = await store.latestPerItem({ statuses: ["retired"] }, { by: "time" });
  const back = items.filter((i) => i.status !== "retired" && retireEvents.has(i.item_id));
  const backIds = back.map((i) => i.item_id);
  // The history of just these items, to find the first move after the retirement.
  const history = backIds.length ? await store.events({ itemIds: backIds, byTime: true }) : [];
  const byItem = new Map<string, typeof history>();
  for (const e of history) byItem.set(e.item_id, [...(byItem.get(e.item_id) ?? []), e]);

  const personName = new Map(people.map((p) => [p.person_id, p.name]));
  const hubName = new Map(hubs.map((h) => [h.hub_id, (h.name || h.hub_id).trim()]));
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));

  const rows = back
    .map((i) => {
      const r = retireEvents.get(i.item_id)!;
      const list = byItem.get(i.item_id) ?? [];
      const at = list.findIndex((e) => e.event_id === r.event_id);
      const next = at >= 0 ? list[at + 1] : list.find((e) => eventTime(e) > eventTime(r) && e.status_after !== "retired");
      return {
        id: i.item_id,
        type: i.item_type,
        retiredAt: r.occurred_at,
        retiredBy: r.recorded_by,
        why: String(r.note ?? "").replace(/^Declared dead:\s*/, ""),
        backAt: next?.occurred_at ?? "",
        backBy: next?.recorded_by ?? "",
        status: i.status,
        holder: i.current_holder ? (personName.get(i.current_holder) ?? i.current_holder) : "",
        hub: hubName.get(i.current_hub) ?? i.current_hub,
        city: hubCity.get(i.current_hub) ?? i.current_hub,
      };
    })
    .sort((a, b) => (Date.parse(b.backAt) || 0) - (Date.parse(a.backAt) || 0) || a.id.localeCompare(b.id));

  const shown = rows.filter((r) => (!typeFilter || r.type === typeFilter) && (!statusFilter || r.status === statusFilter));
  const count = (key: (r: (typeof rows)[number]) => string) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const href = (p: Record<string, string>) => {
    const q = new URLSearchParams(Object.entries({ type: typeFilter, status: statusFilter, ...p }).filter(([, v]) => v));
    return `/back-from-retired${q.size ? `?${q}` : ""}`;
  };
  const pill = (active: boolean): React.CSSProperties => ({
    display: "inline-block",
    padding: "4px 12px",
    marginRight: 6,
    marginBottom: 6,
    borderRadius: 999,
    border: "1px solid currentColor",
    fontWeight: active ? 700 : 400,
    textDecoration: "none",
    opacity: active ? 1 : 0.75,
  });

  return (
    <main className={styles.pageWide}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Back from retired</h1>
      <p className={styles.muted}>
        Items that were retired before and are active again now: in stock, with an FO / IFO, on the way, and so on.
        {" "}{rows.length} item{rows.length === 1 ? "" : "s"}.
      </p>

      <div style={{ margin: "14px 0 4px" }}>
        <Link href={href({ type: "" })} style={pill(!typeFilter)}>All types ({rows.length})</Link>
        {count((r) => r.type).map(([t, n]) => (
          <Link key={t} href={href({ type: t })} style={pill(typeFilter === t)}>
            {ITEM_TYPE_LABELS[t] ?? t} ({n})
          </Link>
        ))}
      </div>
      <div style={{ marginBottom: 12 }}>
        <Link href={href({ status: "" })} style={pill(!statusFilter)}>Any status now</Link>
        {count((r) => r.status).map(([s, n]) => (
          <Link key={s} href={href({ status: s })} style={pill(statusFilter === s)}>
            {STATUS_LABELS[s as Status] ?? s} ({n})
          </Link>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className={styles.muted}>No item matches.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Item</th>
                <th>Type</th>
                <th>Retired on</th>
                <th>Retired by</th>
                <th>Reason</th>
                <th>Brought back on</th>
                <th>Brought back by</th>
                <th>Status now</th>
                <th>With</th>
                <th>Hub</th>
                <th>City</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/inventory/${encodeURIComponent(r.id)}?type=${r.type}`}>{r.id}</Link>
                  </td>
                  <td>{ITEM_TYPE_LABELS[r.type] ?? r.type}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{r.retiredAt ? formatIst(r.retiredAt) : "–"}</td>
                  <td>{r.retiredBy || "–"}</td>
                  <td>{r.why || "–"}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{r.backAt ? formatIst(r.backAt) : "–"}</td>
                  <td>{r.backBy || "–"}</td>
                  <td>{STATUS_LABELS[r.status] ?? r.status}</td>
                  <td>{r.holder || "–"}</td>
                  <td>{r.hub || "–"}</td>
                  <td>{r.city || "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
