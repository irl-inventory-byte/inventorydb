import Link from "next/link";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { VIEW_ROLES, storeFor } from "@/lib/access";
import { demoRigsExcelHref } from "@/lib/demo-rigs-excel";
import { one } from "@/lib/labels";
import {
  DEMO_RIG_QC_FILTERS,
  DEMO_RIG_QC_LABELS,
  DEMO_RIG_STATE_FILTERS,
  DEMO_RIG_STATE_LABELS,
  LONG_HELD_DAYS,
  canManageDemoRigs,
  cleanDemoRigFilters,
  filterDemoRigs,
  ignoredDemoRigFilterNote,
  loadDemoRigRows,
} from "@/lib/rsm";
import { formatIst } from "@/lib/time";
import styles from "../dashboard/dashboard.module.css";
import BackLink from "../BackLink";
import { Chip, Days, QcChip } from "./chips";

/**
 * DEMO RIGS: WHO HAS WHICH. Every rig with an RSM, or on its way to one. Admin and demo rig managers only
 * (lib/rsm.ts). Filters by RSM, city, state, QC result and rig; the Excel download uses the same filters.
 * Below: faulty demo rigs an RSM sent to the QC team (with the RSM's fault note) that QC still has.
 */
export default async function DemoRigsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole(...VIEW_ROLES);
  const store = storeFor(user.role, "rig");
  const { rows: all, people, faulty } = await loadDemoRigRows(store, { withFaulty: true });
  if (!canManageDemoRigs(user, people)) redirect("/?denied=1");

  const sp = await searchParams;
  // An unknown state or QC value, or an RSM or city no demo rig has (old or mistyped link), is ignored here
  // and in the Excel, and named below.
  const { filters, ignored } = cleanDemoRigFilters(
    {
      rsm: one(sp.rsm),
      city: one(sp.city),
      state: one(sp.state),
      qc: one(sp.qc),
      q: one(sp.q),
    },
    all,
  );
  const rows = filterDemoRigs(all, filters);

  const withRsm = all.filter((r) => r.state === "with").length;
  const onWay = all.filter((r) => r.state === "on_way").length;
  const long = all.filter((r) => r.state === "with" && r.days >= LONG_HELD_DAYS).length;
  const noFilter = { rsm: "", city: "", state: "", qc: "", q: "" };
  const qcFailed = filterDemoRigs(all, { ...noFilter, qc: "fail" }).length;
  const qcPending = filterDemoRigs(all, { ...noFilter, qc: "qc_pending" }).length;
  const rsms = new Set(all.filter((r) => r.state === "with").map((r) => r.rsmId)).size;

  const rsmOptions = [...new Map(all.map((r) => [r.rsmId, r.rsm])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const cityOptions = [...new Set(all.map((r) => r.city).filter(Boolean))].sort();
  const excel = demoRigsExcelHref(filters);
  const tile = (value: number, label: string, query: string) => (
    <Link className={styles.tile} href={query ? `/demo-rigs?${query}` : "/demo-rigs"}>
      <span className={styles.tileValue}>{value}</span>
      <span className={styles.tileLabel}>{label}</span>
    </Link>
  );

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>Demo rigs: who has which</h1>
        <p className={styles.muted}>
          Every demo rig with an RSM, or on its way to one. Only Admin and demo rig managers can see this.
        </p>

        <div className={styles.tiles}>
          {tile(withRsm, "Demo rigs with RSMs", "state=with")}
          {tile(onWay, "On the way (not received)", "state=on_way")}
          {tile(long, `Held over ${LONG_HELD_DAYS} days`, "state=long")}
          {tile(qcFailed, "QC failed", "qc=fail")}
          {tile(qcPending, "QC pending", "qc=qc_pending")}
          {tile(rsms, "RSMs holding rigs", "")}
        </div>

        <form className={styles.filters} method="get" action="/demo-rigs">
          <select name="rsm" defaultValue={filters.rsm} aria-label="RSM">
            <option value="">All RSMs</option>
            {rsmOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select name="city" defaultValue={filters.city} aria-label="City">
            <option value="">All cities</option>
            {cityOptions.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select name="state" defaultValue={filters.state} aria-label="State">
            <option value="">All states</option>
            {DEMO_RIG_STATE_FILTERS.map((v) => (
              <option key={v} value={v}>
                {DEMO_RIG_STATE_LABELS[v]}
              </option>
            ))}
          </select>
          <select name="qc" defaultValue={filters.qc} aria-label="QC result">
            <option value="">All QC results</option>
            {DEMO_RIG_QC_FILTERS.map((v) => (
              <option key={v} value={v}>
                {DEMO_RIG_QC_LABELS[v]}
              </option>
            ))}
          </select>
          <input
            name="q"
            defaultValue={filters.q}
            placeholder="Search rig ID"
            aria-label="Search rig ID"
            style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border)", font: "inherit", fontSize: "0.9rem" }}
          />
          <button type="submit">Apply</button>
          <Link href="/demo-rigs" className={styles.link}>
            Clear
          </Link>
          <a href={excel} className={styles.link} style={{ marginLeft: "auto" }}>
            Download Excel
          </a>
        </form>

        {ignored.length > 0 && (
          <p className={styles.muted} role="status" style={{ marginTop: 8 }}>
            {ignored.map(({ key, value }) => (
              <span key={key} style={{ display: "block" }}>
                {ignoredDemoRigFilterNote({ key, value })}
              </span>
            ))}
          </p>
        )}

        <div className={styles.card} style={{ marginTop: 12 }}>
          {rows.length === 0 ? (
            <p className={styles.muted}>No demo rigs match.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">RSM</th>
                    <th scope="col">City</th>
                    <th scope="col">State</th>
                    <th scope="col">Since</th>
                    <th scope="col" className={styles.num}>Days</th>
                    <th scope="col">Sent by</th>
                    <th scope="col">QC</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.itemId}>
                      <td>
                        <Link href={`/inventory/${encodeURIComponent(r.itemId)}?type=rig`}>
                          <strong>{r.itemId}</strong>
                        </Link>
                        {r.brandModel && <span className={styles.muted}> · {r.brandModel}</span>}
                      </td>
                      <td>{r.rsm}</td>
                      <td>{r.city || "—"}</td>
                      <td>{r.state === "with" ? <Chip tone="green">With RSM</Chip> : <Chip tone="grey">On the way</Chip>}</td>
                      <td>{r.since ? formatIst(r.since) : "—"}</td>
                      <td className={styles.num}>
                        <Days days={r.days} />
                      </td>
                      <td>{r.sentBy}</td>
                      <td>
                        <QcChip qc={r.qc} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <p className={styles.muted} style={{ marginTop: 8 }}>
          Showing {rows.length} of {all.length}. Click a rig to open its full history.
        </p>

        <h2 style={{ marginTop: 24 }}>Sent to QC by an RSM ({faulty.length})</h2>
        <p className={styles.muted}>
          Faulty demo rigs an RSM sent to the QC team, with what they said was wrong. They stay listed while the QC
          team has them.
        </p>
        <div className={styles.card} style={{ marginTop: 8 }}>
          {faulty.length === 0 ? (
            <p className={styles.muted}>No faulty demo rigs are with the QC team.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">Sent by (RSM)</th>
                    <th scope="col">Sent on</th>
                    <th scope="col">What is wrong</th>
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {faulty.map((r) => (
                    <tr key={r.itemId}>
                      <td>
                        <Link href={`/inventory/${encodeURIComponent(r.itemId)}?type=rig`}>
                          <strong>{r.itemId}</strong>
                        </Link>
                        {r.brandModel && <span className={styles.muted}> · {r.brandModel}</span>}
                      </td>
                      <td>{r.rsm}</td>
                      <td>{r.sentAt ? formatIst(r.sentAt) : "—"}</td>
                      <td style={{ whiteSpace: "pre-wrap" }}>{r.fault || "—"}</td>
                      <td>
                        {r.state === "on_way" ? (
                          <Chip tone="amber">Sent to QC (not received)</Chip>
                        ) : (
                          <Chip tone="grey">With QC{r.qcPerson ? ` · ${r.qcPerson}` : ""}</Chip>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
