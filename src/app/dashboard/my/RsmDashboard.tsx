import Link from "next/link";
import type { Store } from "@/lib/store";
import { LONG_HELD_DAYS, loadDemoRigRows } from "@/lib/rsm";
import { formatIst } from "@/lib/time";
import styles from "../dashboard.module.css";
import BackLink from "../../BackLink";
import { Days, QcChip } from "../../demo-rigs/chips";

/** An RSM's My dashboard: the demo rigs with them, and the ones on the way to them (lib/rsm.ts). */
export default async function RsmDashboard({ store, personId }: { store: Store; personId: string }) {
  const { rows: all } = personId ? await loadDemoRigRows(store) : { rows: [] };
  const mine = all.filter((r) => r.rsmId === personId);
  const withMe = mine.filter((r) => r.state === "with");
  const onWay = mine.filter((r) => r.state === "on_way");
  const long = withMe.filter((r) => r.days >= LONG_HELD_DAYS).length;
  const rigLink = (id: string) => (
    <Link href={`/inventory/${encodeURIComponent(id)}?type=rig`}>
      <strong>{id}</strong>
    </Link>
  );

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>My dashboard</h1>
        <p className={styles.muted}>Demo rigs with you right now, and the ones on the way to you.</p>
        {!personId && (
          <p className={styles.warn}>
            Your login is not linked to a person in People, so no demo rigs can show here. Ask an admin to link you on
            the Users screen.
          </p>
        )}

        <div className={styles.tiles}>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{withMe.length}</span>
            <span className={styles.tileLabel}>Demo rigs with me</span>
          </div>
          <Link className={styles.tile} href="/handover/receive">
            <span className={styles.tileValue}>{onWay.length}</span>
            <span className={styles.tileLabel}>On the way to me (to receive)</span>
          </Link>
          <div className={styles.tile}>
            <span className={styles.tileValue}>{long}</span>
            <span className={styles.tileLabel}>Held over {LONG_HELD_DAYS} days</span>
          </div>
        </div>

        <section className={styles.card} style={{ marginTop: 12 }}>
          <h2>Demo rigs with me</h2>
          {withMe.length === 0 ? (
            <p className={styles.muted}>No demo rigs are with you.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">Received</th>
                    <th scope="col">From</th>
                    <th scope="col" className={styles.num}>Days with me</th>
                    <th scope="col">QC</th>
                  </tr>
                </thead>
                <tbody>
                  {withMe.map((r) => (
                    <tr key={r.itemId}>
                      <td>{rigLink(r.itemId)}</td>
                      <td>{r.since ? formatIst(r.since) : "—"}</td>
                      <td>{r.sentBy}</td>
                      <td className={styles.num}>
                        <Days days={r.days} />
                      </td>
                      <td>
                        <QcChip qc={r.qc} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {withMe.length > 0 && (
            <p className={styles.muted}>
              Demo over? <Link href="/handover/send">Send the rig back to a demo rig manager, on to another RSM, or to the QC team if faulty</Link>.
            </p>
          )}
        </section>

        <section className={styles.card} style={{ marginTop: 12 }}>
          <h2>On the way to me</h2>
          {onWay.length === 0 ? (
            <p className={styles.muted}>Nothing is on the way to you.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Rig</th>
                    <th scope="col">Sent</th>
                    <th scope="col">By</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {onWay.map((r) => (
                    <tr key={r.itemId}>
                      <td>{rigLink(r.itemId)}</td>
                      <td>{r.since ? formatIst(r.since) : "—"}</td>
                      <td>{r.sentBy}</td>
                      <td>
                        <Link href="/handover/receive">Receive</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
