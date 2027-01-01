import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import { requireRole } from "@/lib/authz";
import { ROLE_LABELS, one } from "@/lib/labels";
import type { Role } from "@/lib/schema";
import type { ReceiptQuery } from "@/lib/store/backend";
import { VIEW_ROLES, storeForAll } from "@/lib/access";
import { formatIst } from "@/lib/time";
import { extraAccessories, receiptDetails } from "@/lib/receipt-accessories";
import styles from "../../admin/admin.module.css";
import { deleteReceipt, restoreReceipt, updateReceiptNote } from "./actions";

const PAGE_SIZE = 50;

const TYPE_LABEL: Record<string, string> = {
  check_out: "Send",
  receive: "Receive",
  correct: "Correction",
  import: "Added",
  retire: "Dead / Retired",
  rnd: "R&D",
  report_lost: "Lost",
  report_damaged: "Damaged",
  reassign_home_hub: "Home hub changed",
};

// Fields in each filter (and the page links), in the address bar: ?q=&type=&city=&role=&person=&from=&to=
const FILTER_KEYS = ["q", "type", "city", "role", "person", "ack", "from", "to"] as const;
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

const actionLink = {
  display: "inline-block",
  padding: "4px 10px",
  border: "1px solid #94a3b8",
  borderRadius: 6,
  fontSize: 13,
  textDecoration: "none",
  whiteSpace: "nowrap",
} as const;

/**
 * RECEIPTS
 * Everyone (admin, IM, rig team): view and download receipts.
 * Admin only: edit the note, delete (hide) and restore receipts.
 * Every admin change is logged in the "receipt_edits" tab.
 */
export default async function ReceiptsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>> | Record<string, string | string[] | undefined>;
}) {
  const user = await requireRole(...VIEW_ROLES.filter((r) => r !== "rsm"));
  const isAdmin = user.role === "admin";

  const sp = (await searchParams) ?? {};
  const q = one(sp.q).trim().toLowerCase();
  const type = one(sp.type);
  // Filters: city (of the From or To hub), role and name (of the From or To person), date range, action.
  const cityF = one(sp.city);
  const roleF = one(sp.role);
  const personF = one(sp.person);
  const fromF = isDay(one(sp.from)) ? one(sp.from) : "";
  const toF = isDay(one(sp.to)) ? one(sp.to) : "";
  const ackF = one(sp.ack); // "", "yes" (Successful) or "pending"
  const showDeleted = isAdmin && one(sp.deletedView) === "1";
  const requestedPage = Number(one(sp.page)) || 1;

  const store = storeForAll(user.role); // SD cards, rigs and mobiles together
  const [hubs, people, edits, acknowledgments] = await Promise.all([
    store.list("hubs"),
    store.list("people"),
    // The tab is created on the first edit, so it may not exist yet.
    store.list("receipt_edits").catch(() => []),
    store.list("acknowledgments").catch(() => []),
  ]);

  // One acknowledgment row per batch at most (see lib/acknowledgment.ts). Batches that never got an
  // acknowledgment ask (corrections, returns to stock, and anything before this feature existed) have
  // no row here at all.
  const ackByBatch = new Map(acknowledgments.map((a) => [a.batch_id, a]));

  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const hub = (id: string) => (id ? (hubName.get(id) ?? id) : "");
  // A hub's city: its City, or its name when City is blank.
  const hubCity = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const roleOf = new Map(people.map((p) => [p.person_id, p.role]));

  // Edit log per batch, newest first.
  const editsByBatch = new Map<string, typeof edits>();
  for (const ed of [...edits].sort(
    (a, b) => Date.parse(b.edited_at) - Date.parse(a.edited_at)
  )) {
    const list = editsByBatch.get(ed.batch_id) ?? [];
    list.push(ed);
    editsByBatch.set(ed.batch_id, list);
  }
  const lastDeleteOf = (batchId: string) => editsByBatch.get(batchId)?.find((ed) => ed.field === "deleted");
  const deletedIds = [...editsByBatch.keys()].filter((b) => lastDeleteOf(b)?.new_value.startsWith("yes"));
  const deletedSet = new Set(deletedIds);
  // IM / rig team never see deleted receipts. Admins see them on request.
  const pool = showDeleted ? { batchIds: deletedIds } : { notBatchIds: deletedIds };

  // The receipts are worked out in the database (one per batch, from its first event): only the page
  // shown is read, plus the distinct From / To combinations for the filter lists.
  let ackIds: string[] | undefined;
  if (ackF) {
    ackIds = acknowledgments
      .filter((a) => (ackF === "yes" ? a.answer === "yes" : a.answer !== "yes"))
      .map((a) => a.batch_id);
    if (pool.batchIds) ackIds = ackIds.filter((b) => deletedSet.has(b));
  }
  const day = (d: string, next = false) =>
    `${next ? new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : d}T00:00:00+05:30`;
  const query: ReceiptQuery = {
    pool,
    ...(ackIds ? { batchIds: ackIds, notBatchIds: pool.notBatchIds } : pool),
    ...(type && { actions: [type] }),
    // A city means the hubs whose city it is (From or To side).
    ...(cityF && { anyHubs: hubs.filter((h) => hubCity.get(h.hub_id) === cityF).map((h) => h.hub_id) }),
    ...(roleF && { people: people.filter((p) => p.role === roleF).map((p) => p.person_id) }),
    ...(personF && { names: [personF] }),
    ...(fromF && { since: day(fromF) }),
    ...(toF && { until: day(toF, true) }),
    ...(q && { text: q }),
    limit: PAGE_SIZE,
    offset: 0,
  };
  // The page number is only known once the total is: ask for the requested page, and again for the
  // last page when the request was past the end.
  let result = await store.receipts({ ...query, offset: (Math.max(1, requestedPage) - 1) * PAGE_SIZE });
  const pages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), pages);
  if (page !== Math.max(1, requestedPage)) result = await store.receipts({ ...query, offset: (page - 1) * PAGE_SIZE });
  const total = result.total;

  const shown = result.rows.map(({ head: first, items }) => {
    const batchId = first.batch_id;
    const log = editsByBatch.get(batchId) ?? [];
    const lastDelete = log.find((ed) => ed.field === "deleted");
    const deleted = Boolean(lastDelete && lastDelete.new_value.startsWith("yes"));
    const lastNoteEdit = log.find((ed) => ed.field === "note");
    return {
      batchId,
      action: first.action,
      occurredAt: first.occurred_at,
      fromName: first.from_person,
      fromHub: hub(first.from_hub),
      fromRole: roleOf.get(first.from_id) as Role | undefined,
      toName: first.to_person,
      toHub: hub(first.hub),
      toRole: roleOf.get(first.to_id) as Role | undefined,
      items,
      recordedBy: first.recorded_by,
      ...receiptDetails(first),
      ack: ackByBatch.get(batchId),
      deleted,
      deletedBy: deleted ? lastDelete : undefined,
      lastNoteEdit,
    };
  });

  // Hidden receipts' count, for the admin link.


  // Choices for the filter lists, from the receipts that exist (deleted ones as they are being viewed).
  const groups = result.groups;
  const sortText = (list: Iterable<string>) => [...new Set(list)].sort((a, b) => a.localeCompare(b));
  const cityOptions = sortText(
    groups.flatMap((g) => [hubCity.get(g.from_hub), hubCity.get(g.hub)].filter((c): c is string => !!c)),
  );
  const roleOptions = sortText(
    groups.flatMap((g) => [roleOf.get(g.from_id), roleOf.get(g.to_id)].filter((r): r is Role => !!r)),
  );
  const poolNames = new Set(groups.flatMap((g) => [g.from_person, g.to_person].map((n) => (n ?? "").trim()).filter(Boolean)));
  // With a role chosen, the name list shows only people of that role.
  const nameOptions = sortText(
    roleF
      ? people.filter((p) => p.role === roleF).map((p) => p.name.trim()).filter((n) => poolNames.has(n))
      : poolNames,
  );
  const typeOptions = sortText(groups.map((g) => g.action));
  const filters: Record<string, string> = { q: one(sp.q).trim(), type, city: cityF, role: roleF, person: personF, ack: ackF, from: fromF, to: toF };
  const filtered = FILTER_KEYS.some((k) => filters[k]);
  const deletedCount = !isAdmin
    ? 0
    : showDeleted && !filtered
      ? total
      : (await store.receipts({ pool: { batchIds: [] }, batchIds: deletedIds, limit: 0, offset: 0 })).total;

  const link = (params: Record<string, string>) =>
    `/handover/receipts?${new URLSearchParams({
      ...Object.fromEntries(FILTER_KEYS.filter((k) => filters[k]).map((k) => [k, filters[k]])),
      ...(showDeleted && { deletedView: "1" }),
      ...params,
    })}`;

  const here = link({ page: String(page) });

  const saved = one(sp.saved);
  const deletedMsg = one(sp.deleted);
  const restored = one(sp.restored);
  const error = one(sp.error);

  return (
    <main className={styles.pageWide}>
      <p className={styles.back}>
        <Link href="/dashboard">← Dashboard</Link>
      </p>

      <h1>Receipts</h1>

      <p className={styles.muted}>
        Every send, receive and correction receipt, newest first. Anyone can
        view or download a receipt.
        {isAdmin
          ? " As an admin you can also edit the note or delete a receipt; every change is recorded with your name."
          : " Ask an admin if a receipt needs to be changed."}
      </p>

      {saved && <p className={styles.ok} role="status">Receipt {saved} saved.</p>}
      {deletedMsg && (
        <p className={styles.ok} role="status">
          Receipt {deletedMsg} deleted. Item history is unchanged; an admin can restore it from “Deleted receipts”.
        </p>
      )}
      {restored && <p className={styles.ok} role="status">Receipt {restored} restored.</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}

      <FilterForm className={styles.row} style={{ alignItems: "center" }}>
        <input
          name="q"
          defaultValue={one(sp.q)}
          placeholder="Search batch, serial, person, note or email"
          aria-label="Search receipts"
        />
        <select name="type" defaultValue={type} aria-label="Action">
          <option value="">All actions</option>
          {typeOptions.map((t) => (
            <option key={t} value={t}>
              {TYPE_LABEL[t] ?? t}
            </option>
          ))}
        </select>
        <select name="city" defaultValue={cityF} aria-label="City">
          <option value="">All cities</option>
          {cityOptions.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select name="role" defaultValue={roleF} aria-label="Role">
          <option value="">All roles</option>
          {roleOptions.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r as Role] ?? r}
            </option>
          ))}
        </select>
        <input
          name="person"
          list="receipt-names"
          defaultValue={personF}
          aria-label="Name"
          placeholder="All names"
          style={{ maxWidth: 240 }}
        />
        <select name="ack" defaultValue={ackF} aria-label="Acknowledged">
          <option value="">All acknowledgment</option>
          <option value="yes">Successful</option>
          <option value="pending">Pending</option>
        </select>
        <datalist id="receipt-names">
          {nameOptions.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          From
          <input type="date" name="from" defaultValue={fromF} max={toF || undefined} aria-label="From date" />
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          To
          <input type="date" name="to" defaultValue={toF} min={fromF || undefined} aria-label="To date" />
        </label>
        {showDeleted && <input type="hidden" name="deletedView" value="1" />}
        <button type="submit">Filter</button>
        {filtered && (
          <Link href={showDeleted ? "/handover/receipts?deletedView=1" : "/handover/receipts"}>Clear filters</Link>
        )}
      </FilterForm>
      <p className={styles.muted} style={{ marginTop: 0 }}>
        City, role and name match either side of the receipt (From or To). Pick a role first to shorten the name list,
        then press Filter.
      </p>

      {isAdmin && (
        <p className={styles.row}>
          {showDeleted ? (
            <Link href="/handover/receipts">← Back to receipts</Link>
          ) : (
            <Link href="/handover/receipts?deletedView=1">
              Deleted receipts ({deletedCount})
            </Link>
          )}
        </p>
      )}

      <p className={styles.muted}>
        {showDeleted ? "Deleted receipts: " : ""}
        {total} receipt{total === 1 ? "" : "s"}.
        {pages > 1 && ` Page ${page} of ${pages}.`}
      </p>

      <div style={{ width: "100%", overflowX: "auto" }}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Date &amp; time (IST)</th>
              <th scope="col">Type</th>
              <th scope="col">Batch</th>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th scope="col">Items</th>
              <th scope="col">Extra accessories</th>
              <th scope="col">Recorded by</th>
              <th scope="col">Note</th>
              <th scope="col">Acknowledged</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>

          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={11} className={styles.muted}>
                  No receipts match.
                </td>
              </tr>
            ) : (
              shown.map((r) => {
                const enc = encodeURIComponent(r.batchId);
                return (
                  <tr key={r.batchId}>
                    <td style={{ whiteSpace: "nowrap" }}>{formatIst(r.occurredAt)}</td>
                    <td>{TYPE_LABEL[r.action] ?? r.action}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.batchId}</td>
                    <td>
                      {r.fromName || "—"}
                      {r.fromRole && (
                        <div className={styles.muted}>{ROLE_LABELS[r.fromRole] ?? r.fromRole}</div>
                      )}
                      {r.fromHub && <div className={styles.muted}>{r.fromHub}</div>}
                    </td>
                    <td>
                      {r.toName || "—"}
                      {r.toRole && (
                        <div className={styles.muted}>{ROLE_LABELS[r.toRole] ?? r.toRole}</div>
                      )}
                      {r.toHub && <div className={styles.muted}>{r.toHub}</div>}
                    </td>
                    <td>{r.items}</td>
                    <td style={{ minWidth: 145 }}>
                      {r.accessories ? extraAccessories : <span className={styles.muted}>—</span>}
                    </td>
                    <td style={{ overflowWrap: "anywhere" }}>{r.recordedBy || "—"}</td>
                    <td style={{ minWidth: 125, overflowWrap: "anywhere" }}>
                      {r.note || <span className={styles.muted}>—</span>}
                      {r.lastNoteEdit && (
                        <div className={styles.muted} style={{ marginTop: 4 }}>
                          Note edited by {r.lastNoteEdit.edited_by_name || r.lastNoteEdit.edited_by_email},{" "}
                          {formatIst(r.lastNoteEdit.edited_at)}
                        </div>
                      )}
                      {r.deletedBy && (
                        <div className={styles.error} style={{ marginTop: 4 }}>
                          Deleted by {r.deletedBy.edited_by_name || r.deletedBy.edited_by_email},{" "}
                          {formatIst(r.deletedBy.edited_at)}
                          {r.deletedBy.new_value.length > 3 && ` (${r.deletedBy.new_value.slice(6)})`}
                        </div>
                      )}
                    </td>

                    <td style={{ whiteSpace: "nowrap" }}>
                      {!r.ack ? (
                        <span className={styles.muted}>—</span>
                      ) : r.ack.answer === "yes" ? (
                        <span style={{ color: "var(--ok-text)", fontWeight: 600 }}>Acknowledged successfully</span>
                      ) : (
                        <span style={{ color: "var(--error-text)", fontWeight: 600 }}>Acknowledgement pending</span>
                      )}
                    </td>

                    <td>
                      {/* Everyone: view and download. */}
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        <Link prefetch={false} href={`/handover/receipt/${enc}?${new URLSearchParams({ back: here })}`} style={actionLink}>
                          View
                        </Link>
                        <a href={`/api/receipt-pdf/${enc}`} style={actionLink} download>
                          Download PDF
                        </a>
                      </div>

                      {/* Admin only: edit, delete, restore. */}
                      {isAdmin && !r.deleted && (
                        <>
                          <details style={{ marginTop: 6 }}>
                            <summary style={{ cursor: "pointer" }}>Edit note</summary>
                            <form action={updateReceiptNote} style={{ display: "grid", gap: 6, marginTop: 6 }} data-progress="1">
                              <input type="hidden" name="batch" value={r.batchId} />
                              <input type="hidden" name="back" value={here} />
                              <textarea
                                name="note"
                                defaultValue={r.note}
                                maxLength={1000}
                                rows={3}
                                aria-label={`Note for receipt ${r.batchId}`}
                                style={{ width: "100%", minWidth: 200, padding: 6 }}
                              />
                              <button type="submit">Save note</button>
                            </form>
                          </details>

                          <details style={{ marginTop: 6 }}>
                            <summary style={{ cursor: "pointer", color: "var(--error-text)" }}>Delete</summary>
                            <form action={deleteReceipt} style={{ display: "grid", gap: 6, marginTop: 6 }} data-progress="1">
                              <input type="hidden" name="batch" value={r.batchId} />
                              <input type="hidden" name="back" value={here} />
                              <input
                                name="reason"
                                placeholder="Reason (optional)"
                                maxLength={500}
                                aria-label={`Reason for deleting ${r.batchId}`}
                              />
                              <button
                                type="submit"
                                style={{ background: "var(--danger-bg)", borderColor: "var(--danger-bg)", color: "var(--danger-text)" }}
                              >
                                Delete receipt
                              </button>
                              <span className={styles.muted} style={{ fontSize: 12 }}>
                                Hides it for everyone. Item history is kept; you can restore it later.
                              </span>
                            </form>
                          </details>
                        </>
                      )}

                      {isAdmin && r.deleted && (
                        <form action={restoreReceipt} style={{ marginTop: 6 }} data-progress="1">
                          <input type="hidden" name="batch" value={r.batchId} />
                          <input type="hidden" name="back" value={here} />
                          <button type="submit">Restore</button>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <p className={styles.row}>
          {page > 1 && <Link href={link({ page: String(page - 1) })}>← Newer</Link>}
          {page < pages && <Link href={link({ page: String(page + 1) })}>Older →</Link>}
        </p>
      )}
    </main>
  );
}