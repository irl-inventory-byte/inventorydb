import { headers } from "next/headers";
import { TypeBadge, TypeCounts, rowTint } from "../../../ItemTypeBadge";
import Link from "next/link";
import { notFound } from "next/navigation";
import { toDataURL as qrToDataURL } from "qrcode";
import { requireRole } from "@/lib/authz";
import { formatPrice, summarizeBatch } from "@/lib/receipt";
import { extraAccessoriesLine } from "@/lib/receipt-accessories";
import { VIEW_ROLES, storeForAll } from "@/lib/access";
import { formatIst } from "@/lib/time";
import { RECEIPT_TYPE_TITLE, byReceiptType, receiptColumns } from "@/lib/receipt-columns";
import { ROLE_LABELS } from "@/lib/labels";
import type { Role } from "@/lib/schema";
import styles from "../../form.module.css";
import PrintButton from "./PrintButton";

// One row on the receipt (same shape as summary.items).
type ReceiptItem = NonNullable<ReturnType<typeof summarizeBatch>>["items"][number];

/**
 * The item list, one table per item type with that type's columns (see lib/receipt-columns.ts):
 * SD cards: Type, Serial, Prism no., Brand / Model, Storage, Colour, Penalty.
 * Rigs: Rig ID / Asset Tag, Brand, Model, Penalty. Mobiles: IMEI, Asset Tag, Serial, Category, Storage, Cost.
 * The header row repeats on each printed page.
 */
function ItemTables({ items, penalty }: { items: ReceiptItem[]; penalty: (item: ReceiptItem) => string }) {
  const groups = byReceiptType(items);
  let n = 0;
  return (
    <>
      {groups.map(({ type, lines }) => {
        const { cols, penaltyTitle } = receiptColumns(type);
        return (
          <div key={type} style={{ marginBottom: 14 }}>
            {groups.length > 1 && (
              <h3 style={{ margin: "10px 0 6px", fontSize: "1rem" }}>
                {RECEIPT_TYPE_TITLE[type]} ({lines.length})
              </h3>
            )}
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  {cols.map((c) => (
                    <th key={c.title} scope="col">
                      {c.title}
                    </th>
                  ))}
                  <th scope="col">{penaltyTitle}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((item) => (
                  <tr key={item.itemId} style={{ breakInside: "avoid", ...rowTint(item.itemType) }}>
                    <td>{++n}</td>
                    {cols.map((c) => (
                      <td key={c.title} style={{ overflowWrap: "anywhere" }}>
                        {c.badge ? <TypeBadge type={item.itemType} storage={item.storage} /> : c.value(item)}
                      </td>
                    ))}
                    {/* The amount saved in items.price. This page does not change or charge it. */}
                    <td style={{ whiteSpace: "nowrap" }}>{penalty(item)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </>
  );
}

const ACTION_TITLE: Record<string, string> = {
  check_out: "Handover receipt",
  receive: "Return receipt",
  correct: "Correction record",
};

// Next.js serves public/Instawork.svg at this URL.
// The path is case-sensitive on Vercel, so the capital "I" must match the file name.
const RECEIPT_LOGO = "/Instawork.svg";

/** Read a string field from a store record, or "" if missing. */
function field(record: unknown, name: string): string {
  if (record && typeof record === "object" && name in record) {
    const value = (record as Record<string, unknown>)[name];
    return value == null ? "" : String(value);
  }
  return "";
}

const looksLikeEmail = (value: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

const sameName = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toLowerCase() ===
  b.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Email for a person on the receipt, from the people database.
 * Order:
 *   1. the id itself, when an admin's email was recorded as the id
 *   2. the person's linked_user (the email saved on the People page)
 *   3. the email of the user account linked to that person_id
 * The person is found by person_id, or by name for older handovers
 * that were saved without an id.
 */
function lookupEmail(
  personId: unknown,
  personName: unknown,
  people: readonly unknown[],
  users: readonly unknown[]
): string {
  const id = personId == null ? "" : String(personId).trim();
  const name = personName == null ? "" : String(personName).trim();

  if (looksLikeEmail(id)) return id;

  const person =
    (id && people.find((p) => field(p, "person_id") === id)) ||
    (name && people.find((p) => sameName(field(p, "name"), name))) ||
    undefined;

  const linked = field(person, "linked_user").trim();
  if (looksLikeEmail(linked)) return linked;

  const pid = field(person, "person_id") || id;
  const user = pid
    ? users.find(
        (u) =>
          field(u, "person_id") === pid &&
          field(u, "active") !== "false"
      )
    : undefined;
  const userEmail = field(user, "email").trim();

  return looksLikeEmail(userEmail) ? userEmail : "";
}

/**
 * Build the receipt URL used in the QR code.
 */
async function baseUrl() {
  const h = await headers();

  const host =
    h.get("x-forwarded-host") ??
    h.get("host") ??
    "localhost:3000";

  const proto =
    h.get("x-forwarded-proto") ??
    (host.startsWith("localhost") ? "http" : "https");

  return `${proto}://${host}`;
}

export default async function ReceiptPage({
  params,
  searchParams,
}: {
  params: Promise<{ batch: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Opened from the Receipts list: go back there (with its filters and page), not to Send.
  const backRaw = (await searchParams)?.back;
  const back = typeof backRaw === "string" && backRaw.startsWith("/handover/receipts") ? backRaw : "";
  const me = await requireRole(...VIEW_ROLES);

  const { batch } = await params;
  const store = storeForAll(me.role);

  const [events, items, hubs, people, users] = await Promise.all([
    store.events({ batchIds: [batch] }),
    store.list("items"),
    store.list("hubs"),
    store.list("people"),
    store.list("users"),
  ]);

  const summary = summarizeBatch(events, items, hubs, batch, {}, people, users);

  if (!summary) {
    notFound();
  }

  // QR CODE GENERATION:
  // The code points to this batch's receipt.
  const receiptUrl =
    `${await baseUrl()}/handover/receipt/` +
    encodeURIComponent(summary.batchId);

  const qr = await qrToDataURL(receiptUrl, {
    margin: 1,
    width: 220,
  });

  // Missing prices must not be displayed as zero.
  const missingPriceCount = summary.items.filter(
    (item) => formatPrice(item.price) === ""
  ).length;

  // Count by storage size, e.g. "256 GB × 20, 512 GB × 6".
  const storageCounts = new Map<string, number>();
  for (const item of summary.items) {
    const key = item.storage || "Not set";
    storageCounts.set(key, (storageCounts.get(key) ?? 0) + 1);
  }
  const storageBreakdown = [...storageCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([size, count]) => `${size} × ${count}`)
    .join(", ");

  const itemCountLabel = `${summary.items.length} item${
    summary.items.length === 1 ? "" : "s"
  }`;

  const totalLabel =
    missingPriceCount > 0 && summary.totalPrice !== null
      ? "Known penalty amounts subtotal"
      : "Total listed penalty amount";

  const totalValue =
    summary.totalPrice !== null
      ? formatPrice(String(summary.totalPrice))
      : "Not set";

  // Return receipts only: what was sent, what came back, what is still out.
  const ret = summary.returnInfo;
  const missingCount = ret?.missing.length ?? 0;
  const returnTotalLabel =
    ret && ret.missingWithoutPrice > 0 && missingCount > 0
      ? "Known penalty amounts subtotal"
      : "Total penalty (items not returned)";

  // Penalty subtotal per item type (shown only when both types are in the batch).
  const amount = (raw: string) => {
    const n = Number(String(raw ?? "").replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const typeSplit = (
    [
      ["sd_card", "SD cards"],
      ["rig", "Rigs"],
      ["mobile", "Mobiles"],
      ["power_bank", "Power banks"],
    ] as const
  )
    .map(([type, label]) => {
      const rows = summary.items.filter((i) => i.itemType === type);
      return { label, count: rows.length, total: rows.reduce((sum, i) => sum + amount(i.price), 0) };
    })
    .filter((t) => t.count > 0);

  const fromLocation = summary.fromHubName || "—";
  const toLocation = summary.hubName || "—";

  // Email IDs of the people on the receipt (blank if not linked).
  const peopleList = people as readonly unknown[];
  const userList = users as readonly unknown[];
  const fromEmail = lookupEmail(summary.fromId, summary.fromName, peopleList, userList);
  const toEmail = lookupEmail(summary.toId, summary.toName, peopleList, userList);

  return (
    <main className={styles.page}>
      {/* Hidden in printed/PDF output. */}
      <p className={`${styles.back} ${styles.noPrint}`}>
        {back ? <Link href={back}>← Receipts</Link> : <Link href="/handover/send">← Send items</Link>}
      </p>

      <div className={styles.receipt}>
        {/* Receipt header: logo and title left, QR right. */}
        <div
          className={styles.receiptHead}
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            flexWrap: "wrap",
            gap: 20,
            breakInside: "avoid",
          }}
        >
          <div style={{ minWidth: 0, flex: "1 1 220px" }}>
            {/* RECEIPT LOGO ONLY:
                File location: public/Instawork.svg
                No website link is attached.
                This image is inside the printable receipt. */}
            {/* eslint-disable-next-line @next/next/no-img-element -- local receipt logo */}
            <img
              src={RECEIPT_LOGO}
              alt="Instawork"
              width={180}
              height={48}
              loading="eager"
              className={styles.receiptLogo}
              style={{
                display: "block",
                width: 180,
                maxWidth: "100%",
                height: "auto",
                marginBottom: 16,
              }}
            />

            <h1>{ACTION_TITLE[summary.action] ?? "Batch record"}</h1>

            <p className={styles.muted}>
              Batch {summary.batchId} · {formatIst(summary.occurredAt)} IST
            </p>
          </div>

          {/* QR CODE DISPLAY:
              Scan this code when receiving the batch. */}
          {/* eslint-disable-next-line @next/next/no-img-element -- generated QR data URI */}
          <img
            src={qr}
            alt={`QR code for batch ${summary.batchId}`}
            width={140}
            height={140}
            loading="eager"
            className={styles.qr}
            style={{ flexShrink: 0 }}
          />
        </div>

        {/* Handover details: who and where, side by side. */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns:
              "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
            gap: 12,
            breakInside: "avoid",
          }}
        >
          <section
            style={{
              border: "1px solid var(--rule)",
              borderRadius: 8,
              padding: "10px 14px",
            }}
          >
            <p className={styles.muted} style={{ margin: 0 }}>
              FROM
            </p>
            <dl className={styles.facts} style={{ marginTop: 6 }}>
              <dt>Person</dt>
              <dd>
                <strong>{summary.fromName || "—"}</strong>
              </dd>

              <dt>Email ID</dt>
              <dd style={{ overflowWrap: "anywhere" }}>{fromEmail || "—"}</dd>

              <dt>Role</dt>
              <dd>{(ROLE_LABELS[summary.fromRole as Role] ?? summary.fromRole) || "—"}</dd>

              <dt>Location</dt>
              <dd>{fromLocation}</dd>
            </dl>
          </section>

          <section
            style={{
              border: "1px solid var(--rule)",
              borderRadius: 8,
              padding: "10px 14px",
            }}
          >
            <p className={styles.muted} style={{ margin: 0 }}>
              TO
            </p>
            <dl className={styles.facts} style={{ marginTop: 6 }}>
              <dt>Person</dt>
              <dd>
                <strong>{summary.toName || "—"}</strong>
              </dd>

              <dt>Email ID</dt>
              <dd style={{ overflowWrap: "anywhere" }}>{toEmail || "—"}</dd>

              <dt>Role</dt>
              <dd>{(ROLE_LABELS[summary.toRole as Role] ?? summary.toRole) || "—"}</dd>

              <dt>Location</dt>
              <dd>{toLocation}</dd>
            </dl>
          </section>
        </div>

        {/* Other batch details. */}
        <dl className={styles.facts}>
          <dt>Date &amp; time</dt>
          <dd>{formatIst(summary.occurredAt)} IST</dd>

          <dt>Items</dt>
          <dd>
            {itemCountLabel}
            {storageBreakdown && ` (${storageBreakdown})`}
          </dd>

          {/* "Name of IC" only on a correction (e.g. an FO -> FO transfer) — on an ordinary send/
              receive, "Recorded by" below is already the FO/IFO themselves, so a separate IC line
              would be misleading there. */}
          {summary.action === "correct" && summary.recordedByName && (
            <>
              <dt>Name of IC</dt>
              <dd>{summary.recordedByName}</dd>
            </>
          )}

          {summary.recordedBy && (
            <>
              <dt>Recorded by</dt>
              <dd style={{ overflowWrap: "anywhere" }}>{summary.recordedBy}</dd>
            </>
          )}

          {summary.note && (
            <>
              <dt>Note</dt>
              <dd style={{ overflowWrap: "anywhere" }}>{summary.note}</dd>
            </>
          )}
        </dl>

        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 14px", margin: "16px 0 10px" }}>
          <h2 style={{ margin: 0 }}>{ret ? `${itemCountLabel} returned` : itemCountLabel}</h2>
          <TypeCounts types={summary.items.map((i) => i.itemType)} />
        </div>

        {/* Item list. The header row repeats on each printed page.
            There is no table footer, so the total prints only once, at the end. */}
        <ItemTables items={summary.items} penalty={(item) => (ret ? formatPrice("0") : formatPrice(item.price) || "Not set")} />

        {/* RETURN RECEIPT: items that were sent but not received, then the summary. */}
        {ret && missingCount > 0 && (
          <>
            <h2 style={{ marginTop: 20 }}>Not returned ({missingCount})</h2>

            <ItemTables items={ret.missing} penalty={(item) => formatPrice(item.price) || "Not set"} />
          </>
        )}

        {ret && (
          <section
            style={{
              display: "grid",
              gap: 6,
              marginLeft: "auto",
              marginTop: 12,
              width: "min(100%, 360px)",
              padding: "12px 14px",
              border: "1px solid var(--rule)",
              borderRadius: 8,
              breakInside: "avoid",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span className={styles.muted}>Items sent</span>
              <span>{ret.sentCount}</span>
            </div>

            {ret.earlierReturnedCount > 0 && (
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                <span className={styles.muted}>Returned earlier</span>
                <span>{ret.earlierReturnedCount}</span>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span className={styles.muted}>Returned now</span>
              <span>{ret.returnedCount}</span>
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span className={styles.muted}>Not returned</span>
              <span>{missingCount}</span>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                paddingTop: 8,
                marginTop: 2,
                borderTop: "1px solid var(--rule)",
                fontSize: "1.05rem",
              }}
            >
              <strong>{returnTotalLabel}</strong>
              <strong style={{ whiteSpace: "nowrap" }}>
                {formatPrice(String(ret.totalPenalty))}
              </strong>
            </div>
          </section>
        )}

        {ret && ret.missingWithoutPrice > 0 && (
          <p className={styles.muted}>
            {ret.missingWithoutPrice} item
            {ret.missingWithoutPrice === 1 ? " has" : "s have"} no valid
            stored amount. Missing amounts are excluded from the total and
            must be verified.
          </p>
        )}

        {/* SEND RECEIPT: summary and total, always after the last item. */}
        {!ret && (
          <>
            {summary.accessories && (
              <p style={{ margin: "0 0 14px", breakInside: "avoid", breakAfter: "avoid" }}>
                <strong>{extraAccessoriesLine}</strong>
              </p>
            )}
            <section
              style={{
                display: "grid",
                gap: 6,
                marginLeft: "auto",
                width: "min(100%, 360px)",
                padding: "12px 14px",
                border: "1px solid var(--rule)",
                borderRadius: 8,
                breakInside: "avoid",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                <span className={styles.muted}>Total items</span>
                <span>{summary.items.length}</span>
              </div>

              {/* Split by type when SD cards and rigs are mixed. */}
              {typeSplit.length > 1 &&
                typeSplit.map((t) => (
                  <div key={t.label} style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                    <span className={styles.muted}>
                      {t.label} ({t.count})
                    </span>
                    <span style={{ whiteSpace: "nowrap" }}>{formatPrice(String(t.total)) || "—"}</span>
                  </div>
                ))}

              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  paddingTop: 8,
                  marginTop: 2,
                  borderTop: "1px solid var(--rule)",
                  fontSize: "1.05rem",
                }}
              >
                <strong>{totalLabel}</strong>
                <strong style={{ whiteSpace: "nowrap" }}>{totalValue}</strong>
              </div>
            </section>

            {missingPriceCount > 0 && (
              <p className={styles.muted}>
                {missingPriceCount} item
                {missingPriceCount === 1 ? " has" : "s have"} no valid stored
                amount. Missing amounts are excluded from the total and must
                be verified.
              </p>
            )}
          </>
        )}

        {/* Use only if this reflects approved company policy.
            The receipt itself does not authorize a deduction.
            On a return receipt it only shows when something is still out. */}
        {(!ret || missingCount > 0) && (
          <p
            className={styles.receiptWarn}
            style={{
              marginTop: 8,
              padding: "12px 14px",
              border: "1px solid #b91c1c",
              borderLeft: "4px solid #b91c1c",
              borderRadius: 6,
              backgroundColor: "var(--error-bg)",
              color: "var(--error-text)",
              fontSize: 14,
              lineHeight: 1.6,
              fontWeight: 600,
              breakInside: "avoid",
            }}
          >
            <strong>IMPORTANT — ITEM RESPONSIBILITY:</strong> You are
            responsible for the safekeeping and timely return of the items
            listed on this receipt. Any loss or damage must be reported
            immediately. If you are found responsible following review, the
            applicable penalty may be deducted from your salary, subject to
            company policy, any required consent, and applicable law. The
            listed amounts are not an automatic charge.
          </p>
        )}
      </div>

      {/* Keep the existing print button outside printable content. */}
      <div className={styles.noPrint}>
        <PrintButton />
      </div>
    </main>
  );
}