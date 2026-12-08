import { requireRole } from "@/lib/authz";
import { one, ITEM_TYPE_LABELS } from "@/lib/labels";
import { IC_TRANSFER_ROLES, handoverStoreFor } from "@/lib/access";
import { formatIst } from "@/lib/time";
import Link from "next/link";
import { howLong } from "@/lib/attention";
import type { Hub, Item } from "@/lib/schema";
import styles from "../../handover/form.module.css";
import { transferFoToFo } from "../actions";
import BackLink from "../../BackLink";
import FromFoPicker from "./FromFoPicker";
import FoToFoFields, { type OverdueItem } from "./FoToFoFields";

const HOUR = 60 * 60 * 1000;

const ACTION_WORDS: Record<string, string> = {
  send: "Sent",
  receive: "Received",
  correct: "Transfer / correction",
};

/** Items held by this FO now, oldest first: date they got it, type, asset tag, city, hours held. */
function heldItems(items: Item[], personId: string, hubs: Hub[], foCity: string): OverdueItem[] {
  const now = Date.now();
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city ?? "").trim() || h.name]));
  return items
    .filter((i) => i.current_holder === personId && i.status === "with_fo" && i.updated_at)
    .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
    .map((i) => {
      const hours = (now - Date.parse(i.updated_at)) / HOUR;
      let tag = "";
      try {
        tag = String(JSON.parse(i.attributes || "{}")["Asset Tag"] ?? "").trim();
      } catch {
        // no saved details
      }
      return {
        id: i.item_id,
        type: ITEM_TYPE_LABELS[i.item_type as keyof typeof ITEM_TYPE_LABELS] ?? i.item_type ?? "SD card",
        tag: tag || i.item_id,
        city: (i.hub && cityOf.get(i.hub)) || i.hub || foCity,
        since: formatIst(i.updated_at),
        held: howLong(hours),
        hoursAgo: hours,
        receipt: "",
        overdue: hours >= 48,
      };
    });
}

// The original "Transfer to FO" (Bangalore stock → FO) flow — transferToFo in ../actions, the
// IcTransferFields component — is still in the codebase, just not rendered here any more: this page
// now only offers "Transfer between FOs". Removed, not deleted, in case it's wanted back later.
export default async function IcTransferPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole(...IC_TRANSFER_ROLES);
  const sp = await searchParams;
  const store = handoverStoreFor(user.role);
  const [people, hubs, items] = await Promise.all([
    store.list("people"),
    store.list("hubs"),
    store.list("items"),
  ]);

  // A hub's city (falling back to its name), e.g. "Rig_team_BLR" → "Bangalore".
  const hubName = new Map(hubs.map((h) => [h.hub_id, (h.city ?? "").trim() || h.name]));

  // Who's actually recording this transfer — the signed-in person's real name when they're linked to
  // a People row, falling back to their login email (e.g. an Admin with no People link).
  const me = people.find((p) => p.person_id === user.personId);
  const loggedInAs = me?.name || user.email || "";

  // Every active FO, for both the "From" picker above and the "Send to" picker below — same shape
  // both pickers already used ("city" here is really the hub's name, same convention the recipient
  // picker used before this change; kept as-is so "fixed to the same city" below is a literal string
  // match with no new lookup needed).
  const fos = people
    .filter((p) => (p.role === "fo" || p.role === "ifo") && p.active !== "false")
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => ({
      id: p.person_id,
      name: p.role === "ifo" ? `${p.name} (IFO)` : p.name,
      city: hubName.get(p.hub) ?? p.hub,
    }));
  // Only cities that have at least one active FO or IFO, so picking a city always lists names.
  const activeCities = [...new Set(fos.map((f) => f.city))].sort((a, b) => a.localeCompare(b));

  const fromCityFilter = one(sp.fromCity);
  const fromId = one(sp.from);
  const fromPerson = fromId ? people.find((p) => p.person_id === fromId && (p.role === "fo" || p.role === "ifo")) : undefined;
  // The city picked at the top fixes the "Send to" city too, even before an FO is chosen.
  const fromCity = fromPerson ? (hubName.get(fromPerson.hub) ?? fromPerson.hub) : fromCityFilter;
  // An FO whose hub was switched off keeps their city in the list.
  if (fromCity && !activeCities.includes(fromCity)) activeCities.push(fromCity);

  // Every item this FO holds now, oldest first, with how long they've had it (48h+ shows red).
  const overdueItems: OverdueItem[] | undefined = fromPerson
    ? heldItems(items, fromPerson.person_id, hubs, fromCity ?? "")
    : undefined;

  // The receipts these held items came to this FO on: for each item, the newest event that handed it
  // to this FO. Items with none (e.g. added by an edit) just show no receipt.
  const receivedOn = new Map<string, string>(); // item_id → batch_id
  if (fromPerson && overdueItems?.length) {
    const ids = overdueItems.map((i) => i.id);
    const latest = await store.latestPerItem(
      { itemIds: ids, toIds: [fromPerson.person_id], statuses: ["with_fo"] },
      { by: "seq", itemIds: ids },
    );
    for (const [id, e] of latest) if (e.batch_id) receivedOn.set(id, String(e.batch_id));
    for (const item of overdueItems) item.receipt = receivedOn.get(item.id) ?? "";
  }
  const batchIds = [...new Set(receivedOn.values())];
  const receipts = fromPerson
    ? batchIds.length
      ? await store.receipts({ batchIds, pool: {}, limit: batchIds.length, offset: 0 })
      : { total: 0, rows: [], groups: [] }
    : undefined;
  const receiptList = receipts && (
    <div className={styles.field}>
      <label className={styles.label}>Receipts of these items</label>
      <div className={styles.control} style={{ overflowX: "auto" }}>
        {receipts.rows.length === 0 ? (
          <p className={styles.hint}>No receipts for the items this FO has now.</p>
        ) : (
          <>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>What</th>
                  <th>From → To</th>
                  <th>Items</th>
                  <th>Receipt</th>
                </tr>
              </thead>
              <tbody>
                {receipts.rows.map(({ head, items: count }, n) => {
                  const batch = String(head.batch_id ?? "");
                  const enc = encodeURIComponent(batch);
                  return (
                    <tr key={`${batch}-${n}`}>
                      <td style={{ whiteSpace: "nowrap" }}>{formatIst(String(head.occurred_at ?? ""))}</td>
                      <td>{ACTION_WORDS[String(head.action)] ?? String(head.action ?? "")}</td>
                      <td>
                        {String(head.from_person ?? "") || "—"} → {String(head.to_person ?? "") || "—"}
                      </td>
                      <td>{count}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <Link href={`/handover/receipt/${enc}`}>View</Link>
                        {" · "}
                        <a href={`/api/receipt-pdf/${enc}`} download>
                          PDF
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <BackLink />
      </p>
      <h1>Transfer between FOs</h1>
      <p className={styles.hint}>
        Move an item that&apos;s already with one FO straight to a different FO. This happens
        immediately. A receipt is emailed to both people and to whoever records the transfer; the
        receiving FO/IFO gets a &quot;Yes, I acknowledge&quot; button in it.
      </p>

      <div className={styles.field}>
        <label className={styles.label}>Logged in as</label>
        <div className={styles.control}>
          <p style={{ margin: 0, fontWeight: 600 }}>{loggedInAs}</p>
        </div>
      </div>

      <div className={styles.field}>
        <label className={styles.label}>From (field officer)</label>
        <div className={styles.control}>
          <FromFoPicker fos={fos} cities={activeCities} defaultCity={fromCity} defaultFrom={fromPerson ? fromId : ""} />
          <p className={styles.hint}>
            {fromPerson
              ? `Showing ${fromPerson.name}'s items below (red: held more than 48 hours), then the receipts they got them on.`
              : "Pick a city and FO to see their overdue items below — or skip this and type/scan item IDs directly."}
          </p>
        </div>
      </div>

      <form action={transferFoToFo} className={styles.form}>
        <FoToFoFields
          fos={fos}
          cities={activeCities}
          overdueItems={overdueItems}
          lockedCity={fromCity || undefined}
          excludeId={fromPerson?.person_id}
          receipts={receiptList}
        />

        <div className={styles.field}>
          <label className={styles.label} htmlFor="fonote">
            Notes *
          </label>
          <div className={styles.control}>
            <textarea id="fonote" name="note" rows={3} className={styles.textarea} required />
            <p className={styles.hint}>Required — say what this transfer is for.</p>
          </div>
        </div>

        <div className={styles.actions}>
          <button type="submit">Transfer</button>
        </div>

        {one(sp.fdone) && (
          <p className={`${styles.ok} ${styles.result}`}>
            Moved {one(sp.fdone)} item(s) to {one(sp.fperson)}.
          </p>
        )}
        {one(sp.ferror) && <p className={`${styles.error} ${styles.result}`}>{one(sp.ferror)}</p>}
      </form>
    </main>
  );
}