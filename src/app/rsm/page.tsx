import { requireRole } from "@/lib/authz";
import { handoverStoreFor } from "@/lib/access";
import { daysSince } from "@/lib/rsm";
import styles from "../handover/form.module.css";
import BackLink from "../BackLink";
import RsmScanner from "./RsmScanner";

/** RSM phone page (user, 2026-12-21): scan a demo rig's QR to take it, scan again to return it. */
export default async function RsmPage() {
  const user = await requireRole("rsm");
  const store = handoverStoreFor(user.role);
  const [items, people] = await Promise.all([store.list("items"), store.list("people")]);
  const me = people.find((p) => p.person_id === user.personId && p.role === "rsm" && p.active !== "false");
  const mine = me
    ? items.filter((i) => i.item_type === "rig" && i.status === "with_rsm" && i.current_holder === me.person_id).sort((a, b) => a.item_id.localeCompare(b.item_id))
    : [];

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>My demo rigs</h1>
      {!me ? (
        <p className={styles.error}>
          Your login is not linked to an RSM person, so you can&apos;t scan yet. Ask an admin to add you in People with
          role RSM and link your login on the Users screen.
        </p>
      ) : (
        <>
          <p className={styles.hint}>Scan the QR on the rig. Taking it makes it yours at once; returning sends it back.</p>
          <RsmScanner />
          <h2 style={{ fontSize: "1.05rem", marginTop: 24 }}>With you now ({mine.length})</h2>
          {mine.length === 0 ? (
            <p className={styles.muted}>No demo rigs with you.</p>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Rig</th>
                  <th>Since</th>
                </tr>
              </thead>
              <tbody>
                {mine.map((i) => (
                  <tr key={i.item_id}>
                    <td>{i.item_id}</td>
                    <td>{daysSince(i.updated_at) === 0 ? "Today" : `${daysSince(i.updated_at)} days`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </main>
  );
}
