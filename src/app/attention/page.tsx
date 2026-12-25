import FilterForm from "@/app/FilterForm";
import Link from "next/link";
import type { CSSProperties } from "react";
import { requireRole } from "@/lib/authz";
import { LATE_AFTER_HOURS } from "@/lib/dashboard";
import type { DelayNote } from "@/lib/schema";
import { storeForAll } from "@/lib/access";
import { getStore } from "@/lib/store";
import { formatIst } from "@/lib/time";
import { currentHoldNotes, loadAttentionFacts, buildAttentionReport, filterDelayed, filterOptions, howLong, TYPE_NAME, type AttentionFilters } from "@/lib/attention";
import { one } from "@/lib/labels";
import Pager, { pageOf } from "../Pager";
import { addDelayNote, deleteDelayNote } from "../dashboard/actions";
import styles from "../dashboard/dashboard.module.css";
import { Icon } from "../dashboard/icons";

// Quick filters for "out for at least this long". 0 = everything (the original LATE_AFTER_HOURS
// cutoff); the others let you narrow straight to "2+ days" etc. without scrolling the table.
const DAY_OPTIONS = [
  { value: "0", label: `All (${LATE_AFTER_HOURS}+ hrs)` },
  { value: "1", label: "1+ day" },
  { value: "2", label: "2+ days" },
  { value: "3", label: "3+ days" },
  { value: "7", label: "7+ days" },
];

export default async function AttentionPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Admin, IM and Internal can open this page (the user asked for Internal access).
  const user = await requireRole("admin", "im", "internal");

  const sp = await searchParams;
  const minDaysRaw = Number(one(sp.days) || "0");
  const minDays = Number.isFinite(minDaysRaw) && minDaysRaw > 0 ? minDaysRaw : 0;
  const typeFilter = one(sp.type);
  const roleFilter = one(sp.role);
  const cityFilter = one(sp.city);
  const filters: AttentionFilters = { minDays, type: typeFilter, role: roleFilter, city: cityFilter };

  // All item types this login can see at once — the same storeForAll(role) pattern dashboard/page.tsx
  // uses for its Monthly report, so a rig-only login (QC, hardware) still only sees rigs, while an IM
  // or admin sees every type together.
  const store = storeForAll(user.role);
  const [items, people, hubs] = await Promise.all([store.list("items"), store.list("people"), store.list("hubs")]);
  // Notes left against individual delayed cards — same delay_notes table and addDelayNote/
  // deleteDelayNote actions the Dashboard's own "Needs attention" table uses (src/app/dashboard/
  // actions.ts); a note saved here shows up there too, and vice versa, since both just read/write
  // the same per-item rows.
  const delayNotes = await getStore().list("delay_notes").catch(() => [] as DelayNote[]);
  const delayNoteLog = delayNotes.slice().sort((a, b) => Date.parse(b.recorded_at || "0") - Date.parse(a.recorded_at || "0"));
  // Latest note per item_id — delayNoteLog is already newest-first, so the first one seen per item wins.
  // Only one page of the notes log is sent to the browser (it had 1,000+ rows).
  const notesPage = pageOf(delayNoteLog, sp.dnpage, 50);

  const now = new Date();
  const { shownDelayed: allDelayed, byType: byTypeAll, delayed: allFlat } = buildAttentionReport(items, await loadAttentionFacts(store, items, now), people, hubs, now);
  // Only notes from each item's current hold (an older note belongs to an earlier send).
  const latestNoteByItem = currentHoldNotes(delayNoteLog, allFlat, now);

  // Each shownDelayed row is several real items grouped together (same type/person/role/city/sentBy/
  // sentOn/issue, collapsed to one row with a Count) — g.key is exactly that grouping key, so this
  // rebuilds "which real items are in this row" from the flat per-item list, for the Note column below.
  const itemsByGroupKey = new Map<string, typeof allFlat>();
  for (const r of allFlat) {
    const k = [r.type, r.person, r.role, r.city, r.sentBy, r.sentOn, r.issue].join("|");
    const arr = itemsByGroupKey.get(k);
    if (arr) arr.push(r);
    else itemsByGroupKey.set(k, [r]);
  }

  // Dropdown options come from the FULL list (before filtering), so picking one filter doesn't hide
  // the others you could still switch to.
  const options = filterOptions(allDelayed);
  const typeKey = new Map(Object.entries(TYPE_NAME).map(([k, v]) => [v, k]));
  const itemHref = (id: string, type: string) =>
    `/inventory/${encodeURIComponent(id)}${typeKey.has(type) ? `?type=${typeKey.get(type)}` : ""}`;

  const shownDelayed = filterDelayed(allDelayed, filters);
  // Only one page of rows goes to the browser (the full table was ~3 MB); counts above still use every row.
  const rowsPage = pageOf(shownDelayed, sp.apage, 100);
  const byType = new Map<string, number>();
  for (const g of shownDelayed) byType.set(g.type, (byType.get(g.type) ?? 0) + g.count);
  const total = [...byType.values()].reduce((sum, n) => sum + n, 0);
  const totalAll = [...byTypeAll.values()].reduce((sum, n) => sum + n, 0);
  const anyFilter = minDays > 0 || !!typeFilter || !!roleFilter || !!cityFilter;

  // Carries the current filters onto another link/the PDF download, same pattern as the Lost items
  // page's `keep()`.
  const withFilters = (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      ...(minDays > 0 && { days: String(minDays) }),
      ...(typeFilter && { type: typeFilter }),
      ...(roleFilter && { role: roleFilter }),
      ...(cityFilter && { city: cityFilter }),
      ...extra,
    }).toString();

  const chip = (on: boolean): CSSProperties => ({
    padding: "6px 14px",
    borderRadius: 999,
    border: "1px solid var(--edge)",
    background: on ? "var(--btn-bg)" : "var(--background)",
    color: on ? "var(--btn-text)" : "var(--secondary)",
    textDecoration: "none",
    fontWeight: on ? 700 : 500,
    fontSize: "0.9rem",
  });

  const selectStyle: CSSProperties = { padding: "6px 10px", borderRadius: 6, border: "1px solid var(--edge)", fontSize: "0.9rem" };

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <div className={styles.top}>
          <div className={styles.brand}>
            <span className={styles.brandIconPlain}>
              <Icon name="alert" size={26} />
            </span>
            <div>
              <h1>Need attention</h1>
              <p className={styles.subtitle}>
                Every Rig, SD card, Mobile and Power bank this login can see that has been with its holder, or
                sent to a hub and not received, or in stock with an IM, for more than {LATE_AFTER_HOURS} hours.
              </p>
            </div>
          </div>
          <div className={styles.actions}>
            <a
              className={`${styles.btn} ${styles.btnReset}`}
              href={`/attention/pdf${withFilters() ? `?${withFilters()}` : ""}`}
              download
            >
              <Icon name="database" size={16} /> Download PDF
            </a>
            <Link className={`${styles.btn} ${styles.btnReset}`} href="/">
              Back to home
            </Link>
          </div>
        </div>

        <section className={styles.card} aria-label="Summary">
          <h2>Summary</h2>
          {totalAll === 0 ? (
            <p className={styles.ok}>
              <span className={`${styles.icon} ${styles.iconGood}`} aria-hidden>
                ✓
              </span>{" "}
              Nothing needs attention right now.
            </p>
          ) : total === 0 ? (
            <p className={styles.ok}>
              <span className={`${styles.icon} ${styles.iconGood}`} aria-hidden>
                ✓
              </span>{" "}
              Nothing matches this filter right now ({totalAll} item{totalAll === 1 ? "" : "s"} need attention overall).
            </p>
          ) : (
            <p className={styles.muted}>
              {total} item{total === 1 ? "" : "s"}
              {anyFilter ? " match this filter" : " need attention"} —{" "}
              {[...byType.entries()].map(([type, count]) => `${count} ${type}${count === 1 ? "" : "s"}`).join(", ")}.
            </p>
          )}
        </section>

        <nav aria-label="Filter by how long out" style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "4px 0 8px" }}>
          {DAY_OPTIONS.map((o) => (
            <Link
              key={o.value}
              href={`/attention?${withFilters({ days: o.value === "0" ? "" : o.value })}`}
              aria-current={o.value === String(minDays) ? "true" : undefined}
              style={chip(o.value === String(minDays))}
            >
              {o.label}
            </Link>
          ))}
        </nav>

        <FilterForm
          action="/attention"
          style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, margin: "0 0 16px" }}
        >
          {minDays > 0 && <input type="hidden" name="days" value={minDays} />}
          <select name="type" defaultValue={typeFilter} style={selectStyle} aria-label="Filter by item type">
            <option value="">All item types</option>
            {options.types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <select name="role" defaultValue={roleFilter} style={selectStyle} aria-label="Filter by role">
            <option value="">All roles</option>
            {options.roles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <select name="city" defaultValue={cityFilter} style={selectStyle} aria-label="Filter by city">
            <option value="">All cities</option>
            {options.cities.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <button
            type="submit"
            style={{ padding: "6px 14px", borderRadius: 6, border: "1px solid var(--edge)", background: "var(--btn-bg)", color: "var(--btn-text)", fontWeight: 600, cursor: "pointer" }}
          >
            Apply
          </button>
          {(typeFilter || roleFilter || cityFilter) && (
            <Link href={`/attention${minDays > 0 ? `?days=${minDays}` : ""}`} style={{ fontSize: "0.85rem" }}>
              Clear type/role/city
            </Link>
          )}
        </FilterForm>

        {shownDelayed.length === 0 && (typeFilter || roleFilter || cityFilter) && (
          <p className={styles.muted}>Nothing needs attention for this filter.</p>
        )}

        {shownDelayed.length > 0 && (
          <section className={styles.card} id="attention" aria-label="Needs attention" style={{ minWidth: 0 }}>
            <h2>Needs attention</h2>
            <p className={styles.muted}>
              Each item an FO, IFO, rig team, internal or hardware-team person has held, or that was sent to a
              hub and not received, for more than {minDays > 0 ? `${minDays * 24}` : LATE_AFTER_HOURS} hours since its last
              send or receive. Cards with the same type, person, sender and send date are one row; Count = how
              many. Oldest first.
            </p>

            <div
              className={styles.tableScroll}
              role="region"
              aria-label="Delayed items — scrollable table"
              tabIndex={0}
              style={{ maxHeight: "640px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}
            >
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Person</th>
                    <th>Role</th>
                    <th>City</th>
                    <th>Sent by</th>
                    <th>Sent on</th>
                    <th>Issue</th>
                    <th>Out for</th>
                    <th>Count</th>
                    <th>Note — what happened</th>
                  </tr>
                </thead>
                <tbody>
                  {rowsPage.rows.map((g) => {
                    // A grouped row can be several real items — each has its own note, so only offer
                    // the quick inline box when they all agree (or only one has a note so far). A row
                    // that disagrees links out to that group instead of showing just one note as if it
                    // spoke for all of them.
                    const groupItems = itemsByGroupKey.get(g.key) ?? [];
                    const itemNotes = groupItems
                      .map((it) => latestNoteByItem.get(it.id))
                      .filter((note): note is NonNullable<typeof note> => !!note && !!note.note.trim());
                    const distinctNotes = new Set(itemNotes.map((note) => note.note.trim()));
                    const existing = itemNotes[0];
                    const forItem = groupItems.length === 1 ? groupItems[0]?.id : (existing?.item_id ?? groupItems[0]?.id);
                    const showInline = distinctNotes.size <= 1;
                    const rowHref = g.href;
                    return (
                      <tr key={g.key}>
                        <td>{g.type}</td>
                        <td>
                          {/* Click the person to see the exact items in this row. */}
                          <details name="attention-items">
                            <summary style={{ cursor: "pointer", color: "var(--link-text)", fontWeight: 600 }}>{g.person}</summary>
                            <div style={{ marginTop: 6, padding: 8, background: "var(--soft-bg)", borderRadius: 8, minWidth: 280 }}>
                              <table style={{ borderCollapse: "collapse", fontSize: "0.8rem", width: "100%" }}>
                                <thead>
                                  <tr>
                                    <th style={{ textAlign: "left", padding: "2px 8px 2px 0" }}>{g.type} ID</th>
                                    <th style={{ textAlign: "left", padding: "2px 8px 2px 0" }}>Status</th>
                                    <th style={{ textAlign: "left", padding: "2px 8px 2px 0" }}>Last moved</th>
                                    <th style={{ textAlign: "left", padding: "2px 0" }}>Out for</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {/* At most 25 here; the inventory link below lists all of them. */}
                                  {groupItems.slice(0, 25).map((it) => (
                                    <tr key={it.id}>
                                      <td style={{ padding: "2px 8px 2px 0" }}><Link prefetch={false} href={itemHref(it.id, it.type)}>{it.id}</Link></td>
                                      <td style={{ padding: "2px 8px 2px 0" }}>{it.status}</td>
                                      <td style={{ padding: "2px 8px 2px 0" }}>{it.sentAt}</td>
                                      <td style={{ padding: "2px 0" }}>{howLong(it.hours)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              {groupItems.length > 25 && (
                                <p style={{ margin: "6px 0 0", fontSize: "0.78rem" }}>…and {groupItems.length - 25} more.</p>
                              )}
                              <Link href={rowHref} style={{ display: "inline-block", marginTop: 6, fontSize: "0.78rem" }}>Open in inventory →</Link>
                            </div>
                          </details>
                        </td>
                        <td>{g.role}</td>
                        <td>{g.city}</td>
                        <td>{g.sentBy}</td>
                        <td>{g.sentOn}</td>
                        <td>{g.issue}</td>
                        <td>{howLong(g.hours)}</td>
                        <td>
                          <Link href={rowHref}>{g.count}</Link>
                        </td>
                        <td style={{ minWidth: 220 }}>
                          {!forItem ? (
                            <span className={styles.muted}>—</span>
                          ) : !showInline ? (
                            <Link href={g.href} style={{ fontSize: "0.8rem" }}>
                              {itemNotes.length} of {groupItems.length} noted — view individually
                            </Link>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                              <div style={{ display: "flex", gap: 6 }}>
                                <form action={addDelayNote} style={{ display: "flex", gap: 6, flex: 1, minWidth: 0 }} data-progress="1">
                                  <input type="hidden" name="item_id" value={forItem} />
                                  <input type="hidden" name="item_type" value={g.type} />
                                  <input type="hidden" name="person" value={g.person} />
                                  <input type="hidden" name="sent_by" value={g.sentBy} />
                                  <input
                                    name="note"
                                    defaultValue={existing?.note ?? ""}
                                    placeholder="What happened? e.g. Called Chandu, will courier it back Mon…"
                                    style={{ flex: 1, minWidth: 0, padding: "4px 8px", border: "1px solid var(--edge)", borderRadius: 6, fontSize: "0.82rem" }}
                                  />
                                  <button type="submit" style={{ padding: "4px 10px", fontSize: "0.8rem" }}>
                                    Save
                                  </button>
                                </form>
                                {existing && (
                                  <form action={deleteDelayNote} data-progress="1">
                                    <input type="hidden" name="note_id" value={existing.note_id} />
                                    <button
                                      type="submit"
                                      title="Delete this note"
                                      style={{ padding: "4px 10px", fontSize: "0.8rem", color: "var(--error-text)", border: "1px solid var(--edge)", borderRadius: 6, background: "var(--background)" }}
                                    >
                                      Delete
                                    </button>
                                  </form>
                                )}
                              </div>
                              {existing && (
                                <span className={styles.muted} style={{ fontSize: "0.72rem" }}>
                                  — {existing.recorded_by_name || existing.recorded_by || "—"}
                                  {existing.recorded_at ? `, ${formatIst(existing.recorded_at)}` : ""}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {delayNoteLog.length > 0 && (
          <section className={styles.card} id="delay-notes" aria-label="Delay notes log" style={{ minWidth: 0, scrollMarginTop: 80 }}>
            <h2>Delay notes ({delayNoteLog.length})</h2>
            <p className={styles.muted}>Every note saved above, against an individual item — newest first.</p>
            <Pager path="/attention" params={sp} param="dnpage" anchor="delay-notes" page={notesPage.page} pages={notesPage.pages} start={notesPage.start} shown={notesPage.rows.length} total={notesPage.total} />
            <div className={styles.tableScroll} style={{ maxHeight: "360px", maxWidth: "100%", overflowY: "auto", overflowX: "auto" }}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Item type</th>
                    <th>Item ID</th>
                    <th>Person</th>
                    <th>With whom</th>
                    <th>Note</th>
                    <th>By</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {notesPage.rows.map((note) => (
                    <tr key={note.note_id}>
                      <td>{note.recorded_at ? formatIst(note.recorded_at) : "—"}</td>
                      <td>{note.item_type || "—"}</td>
                      <td>
                        <Link
                          href={`/inventory/${encodeURIComponent(note.item_id)}${
                            note.item_type ? `?type=${encodeURIComponent(note.item_type)}` : ""
                          }`}
                        >
                          {note.item_id}
                        </Link>
                      </td>
                      <td>{note.person || "—"}</td>
                      <td>{note.sent_by || "—"}</td>
                      <td style={{ whiteSpace: "normal" }}>{note.note}</td>
                      <td>{note.recorded_by_name || note.recorded_by || "—"}</td>
                      <td>
                        <form action={deleteDelayNote} data-progress="1">
                          <input type="hidden" name="note_id" value={note.note_id} />
                          <button
                            type="submit"
                            title="Delete this note"
                            style={{ padding: "3px 8px", fontSize: "0.78rem", color: "var(--error-text)", border: "1px solid var(--edge)", borderRadius: 6, background: "var(--background)" }}
                          >
                            Delete
                          </button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}