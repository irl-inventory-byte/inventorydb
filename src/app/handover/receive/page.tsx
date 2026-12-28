import { rigList } from "@/lib/qc-tracker";
import { getStore } from "@/lib/store";
import { canReturnIssued, returnVersion } from "@/lib/qc-cycle";
import RigSelection from "../../qc-tracker/RigSelection";
import { pullBack } from "../../qc-tracker/actions";
import Link from "next/link";
import {
  actorOptions,
  allowedActors,
  defaultActor,
} from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import { RECEIVE_ROLES, handoverStoreFor } from "@/lib/access";
import { formatIst } from "@/lib/time";
import type { Role, Status } from "@/lib/schema";
import styles from "../../admin/admin.module.css";
import { receiveCards } from "../actions";
import HubSelect from "./HubSelect";
import { mobileAliases } from "@/lib/scan";
import { linkProblem, type LoginRole } from "@/lib/user-link";
import ReceiveScanArea from "./ReceiveScanArea";
import ReceivedList from "./ReceivedList";
import BackLink from "../../BackLink";
import { lastEventsFor } from "@/lib/event-lookup";
import { isRsmFaultSend } from "@/lib/rsm";

export default async function ReceivePage({
  searchParams,
}: PageProps<"/handover/receive">) {
  const user = await requireRole(...RECEIVE_ROLES);
  const sp = await searchParams;
  if (sp.pullBack !== undefined) {
    const store = getStore();
    const ticket = !user.viewOnly && (user.role === "im" || user.role === "admin") && typeof sp.pullBack === "string" && sp.pullBack
      ? (await store.list("qc_tracker")).find(b => b.booking_id === sp.pullBack && b.issue_batch === sp.checkout && canReturnIssued(b))
      : undefined;
    const initial = typeof sp.rig === "string" ? sp.rig : undefined;
    const hub = ticket && (sp.rig === undefined || (initial && rigList(ticket).includes(initial))) && (await store.list("hubs")).find(h => h.hub_id === ticket.hub && h.active !== "false");
    return <main className={styles.page} style={{overflowWrap:"anywhere"}}>
      <h1>Receive items · Rig pullback</h1>
      {ticket && hub ? <form key={returnVersion(ticket) + initial} action={pullBack} className={styles.list} data-progress="1">
        <input type="hidden" name="from" value="im" />
        <input type="hidden" name="id" value={ticket.booking_id} />
        <input type="hidden" name="returnVersion" value={returnVersion(ticket)} />
        <p>From: <strong>{ticket.fo_name}</strong><br />Receive at: <strong>{hub.name}</strong></p>
        <RigSelection rigs={rigList(ticket)} issued initial={initial} />
        <p className={styles.muted}>Selected rigs return to hub stock for a fresh QC check. The last return reopens preparation.</p>
        <label>Reason for pulling back <input name="reason" required maxLength={300} style={{width:"100%"}} /></label>
        <label><input type="checkbox" name="physicalReturn" value="yes" required /> I physically received all selected rigs at this hub.</label>
        <button type="submit">Receive selected rigs</button>
      </form> : <p role="alert" className={styles.error}>This checkout is not available for IM pullback. Refresh the tracker.</p>}
      <p><Link href="/qc-tracker?view=im">Back to IM tracker</Link></p>
    </main>;
  }
  const store = handoverStoreFor(user.role);

  const [items, hubs, people, users] = await Promise.all([
    store.list("items"),
    store.list("hubs"),
    store.list("people"),
    store.list("users"),
  ]);

  const activeHubs = hubs
    .filter((hub) => hub.active !== "false")
    .sort((a, b) => a.name.localeCompare(b.name));

  const hubNames = new Map(
    hubs.map((hub) => [hub.hub_id, hub.name])
  );

  // Existing permissions determine who may record the receipt.
  const byOptions = allowedActors(
    user,
    actorOptions(
      people,
      users,
      (id) => hubNames.get(id) ?? id,
      ["im", "rig", "qc", "hardware", "internal", "rsm"]
    )
  );

  // QC team: receive ANY rig sent to the QC team. Hardware team: receive ANY rig sent to the hardware team.
  // No hub to choose.
  // RSM: only the demo rigs sent to them (lib/rsm.ts).
  const HELD_FROM: Partial<Record<Role, Status>> = { qc: "pending_qc", hardware: "pending_hardware", rsm: "pending_rsm" };
  const heldFrom = HELD_FROM[user.role as Role];
  if (heldFrom) {
    // QC and hardware: every rig sent to the team, whoever it was sent to. Received under your linked person.
    const isRsm = user.role === "rsm";
    const wholeTeam = !isRsm;
    const team = user.role === "qc" ? "QC team" : isRsm ? "you" : "hardware team";
    const notLinked = !user.personId;
    // Exactly why, so the admin knows what to fix (wrong role in People, missing email, inactive, …).
    const whyNotLinked = notLinked
      ? linkProblem(
          users.find((u) => u.email.toLowerCase() === String(user.email ?? "").toLowerCase() && u.active !== "false"),
          user.role as LoginRole,
          people,
        )
      : "";
    const waiting = items.filter(
      (i) => i.status === heldFrom && (!isRsm || (!!user.personId && i.current_holder === user.personId)),
    );
    const personNames = new Map(people.map((p) => [p.person_id, p.name]));
    // Who sent each rig, and when: from the rig's latest handover.
    // Only the waiting rigs' latest events (who sent it and when), not the whole history.
    const eventById = await lastEventsFor(store, waiting);
    const sentBy = (id: string) => {
      const e = eventById.get(id);
      return (e?.from_person || personNames.get(e?.from_id ?? "") || e?.from_id || "—").trim() || "—";
    };
    // A faulty demo rig an RSM sent straight to QC: marked, with the RSM's note on what is wrong.
    const rsmFault = (id: string) => {
      const e = eventById.get(id);
      return isRsmFaultSend(e, people) ? (e?.note ?? "").trim() || "—" : undefined;
    };
    const fromRsm = waiting.filter((i) => rsmFault(i.last_event_id) !== undefined).length;
    const sentOn = (id: string) => {
      const e = eventById.get(id);
      return e?.occurred_at ? formatIst(e.occurred_at) : "—";
    };
    return (
      <main className={styles.page}>
        <p className={styles.back}>
          <BackLink />
        </p>
        <h1>{isRsm ? "Receive demo rigs" : "Receive rigs"}</h1>
        {isRsm ? (
          <p className={styles.muted}>
            Demo rigs sent to you show here until you receive them. Only demo rigs sent to you can be received.
            Scan each rig you have in hand, then press Receive.
          </p>
        ) : (
          <p className={styles.muted}>
            Rigs sent to the {team} show here until someone receives them. Anyone in the {team} can receive them,
            whoever they were sent to. Scan each rig you have in hand, then press Receive.
          </p>
        )}

        {notLinked && (
          <p className={styles.error}>
            Your login is not linked to a person in the People tab, so a receive can&apos;t be recorded under your
            name. {whyNotLinked}
          </p>
        )}
        <h2>
          Waiting for {isRsm ? "you" : `the ${team}`} ({waiting.length})
        </h2>
        {fromRsm > 0 && (
          <p style={{ color: "var(--error-text)" }}>
            <strong>{fromRsm}</strong> faulty demo rig{fromRsm === 1 ? "" : "s"} sent by an RSM: see the fault note under Sent by.
          </p>
        )}
        {waiting.length === 0 ? (
          <p className={styles.muted}>No rigs are waiting for {isRsm ? "you" : `the ${team}`}.</p>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Rig ID / Asset Tag</th>
                {wholeTeam && <th scope="col">Sent to (person)</th>}
                <th scope="col">Sent by</th>
                <th scope="col">Sent on</th>
                <th scope="col">Brand / Model</th>
                <th scope="col">Hub</th>
              </tr>
            </thead>
            <tbody>
              {waiting.map((i) => (
                <tr key={i.item_id}>
                  <td>
                    <Link href={`/inventory/${encodeURIComponent(i.item_id)}`}>{i.item_id}</Link>
                  </td>
                  {wholeTeam && (
                    <td>
                      <strong>{personNames.get(i.current_holder) ?? (i.current_holder || "—")}</strong>
                    </td>
                  )}
                  <td>
                    {sentBy(i.last_event_id)}
                    {rsmFault(i.last_event_id) !== undefined && (
                      <>
                        {" "}
                        <span
                          style={{ display: "inline-block", padding: "1px 7px", borderRadius: 999, fontSize: 12, fontWeight: 600, background: "var(--error-bg)", color: "var(--error-text)" }}
                        >
                          RSM · faulty demo rig
                        </span>
                        <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>
                          <strong>Fault:</strong> {rsmFault(i.last_event_id)}
                        </div>
                      </>
                    )}
                  </td>
                  <td>{sentOn(i.last_event_id)}</td>
                  <td>{[i.brand, i.model].filter(Boolean).join(" ") || "—"}</td>
                  <td>{hubNames.get(i.current_hub) ?? i.current_hub}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <form action={receiveCards} className={styles.list} style={{ marginTop: 16 }} data-progress="1">
          <input type="hidden" name="hub" value="" />
          <ReceiveScanArea
            hub=""
            hubNames={Object.fromEntries(hubNames)}
            allowed={[heldFrom]}
            items={(isRsm ? items.filter((i) => i.item_type === "rig" && (i.status !== heldFrom || i.current_holder === user.personId)) : items).map((item) => ({
              id: item.item_id,
              status: item.status,
              hub: item.current_hub,
              type:
                item.item_type === "rig" || item.item_type === "mobile" || item.item_type === "power_bank"
                  ? item.item_type
                  : "sd_card",
              ...(item.item_type === "mobile" && { aliases: mobileAliases(item.attributes) }),
            }))}
          />
          <div className={styles.row}>
            {byOptions.length ? (
              <span>
                Received by: <strong>{byOptions[0].label}</strong>
              </span>
            ) : (
              <span className={styles.error}>
                Your login is not linked to an active person in People. Ask an admin to link you.
              </span>
            )}
            <input name="note" placeholder="Note (optional)" aria-label="Note" />
            <button type="submit" disabled={!byOptions.length}>
              Receive rigs
            </button>
          </div>

          {one(sp.done) && (
            <p className={styles.ok} role="status">
              Received {one(sp.done)} rig(s). They are now with you.
            </p>
          )}
        {one(sp.done) && one(sp.batch) && <ReceivedList batch={one(sp.batch)} />}
          {one(sp.error) && (
            <p className={styles.error} role="alert">
              {one(sp.error)}
            </p>
          )}
          <Link href="/handover/send">Send rigs instead →</Link>
        </form>
      </main>
    );
  }

  // Count items waiting to be received at each hub.
  const pendingByHub = new Map<string, number>();

  for (const item of items) {
    if (item.status === "pending") {
      pendingByHub.set(
        item.current_hub,
        (pendingByHub.get(item.current_hub) ?? 0) + 1
      );
    }
  }

  const busiest = [...pendingByHub.entries()]
    .sort((a, b) => b[1] - a[1])[0]?.[0];

  // Preserve the existing receiving-hub selection logic.
  const isActive = (id?: string) =>
    Boolean(id) &&
    activeHubs.some((hub) => hub.hub_id === id);

  const myHub = people.find(
    (person) => person.person_id === user.personId
  )?.hub;

  const requestedHub = one(sp.hub);

  const hub = isActive(requestedHub)
    ? requestedHub
    : isActive(myHub)
      ? myHub!
      : isActive(busiest)
        ? busiest!
        : (
            activeHubs.find(
              (candidate) => candidate.is_central === "true"
            )?.hub_id ??
            activeHubs[0]?.hub_id ??
            ""
          );

  const waitingElsewhere = [...pendingByHub.entries()]
    .filter(([id]) => id !== hub);

  const preferredActor = defaultActor(user);

  const selectedActor = byOptions.some(
    (option) => option.value === preferredActor
  )
    ? preferredActor
    : (byOptions[0]?.value ?? "");

  const canReceive = Boolean(hub) && byOptions.length > 0;

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        <BackLink />
      </p>

      <h1>Receive items</h1>

      <p className={styles.muted}>
        Take items into stock at a hub: items sent to it, or
        items coming back from an IFO, FO or the rig team.
        Scan the QR codes into the box.
      </p>

      {/* Receiving hub selection. */}
      <form method="get" className={styles.row}>
        <HubSelect
          hubs={activeHubs.map((candidate) => ({
            id: candidate.hub_id,
            name: candidate.name,
          }))}
          value={hub}
        />

        <noscript>
          <button type="submit">Change hub</button>
        </noscript>
      </form>

      <p className={styles.muted}>
        Choose the hub first, then scan. Items sent to a hub
        can only be received there.
      </p>

      {!hub && (
        <p className={styles.error}>
          No active receiving hub is available. Ask an
          administrator to configure a hub.
        </p>
      )}

      {waitingElsewhere.length > 0 && (
        <p className={styles.muted}>
          Also waiting at other hubs:{" "}
          {waitingElsewhere.map(([id, count], index) => (
            <span key={id}>
              {index > 0 && ", "}

              <Link
                href={`/handover/receive?${new URLSearchParams({
                  hub: id,
                })}`}
              >
                {hubNames.get(id) ?? id} ({count})
              </Link>
            </span>
          ))}
        </p>
      )}

      <form action={receiveCards} className={styles.list} data-progress="1">
        <input type="hidden" name="hub" value={hub} />

        {/* Item scan box (batch receive from a receipt QR is switched off). */}
        <ReceiveScanArea
          hub={hub}
          hubNames={Object.fromEntries(hubNames)}
          items={items.map((item) => ({
            id: item.item_id,
            status: item.status,
            hub: item.current_hub,
            type:
              item.item_type === "rig" || item.item_type === "mobile" || item.item_type === "power_bank"
                ? item.item_type
                : "sd_card",
            ...(item.item_type === "mobile" && { aliases: mobileAliases(item.attributes) }),
          }))}
        />

        {/* Receive from has been removed.
            Received by remains to identify the recorder. */}
        <div className={styles.row}>
          {user.role === "admin" ? (
            <select
              name="by"
              defaultValue={selectedActor}
              aria-label="Received by"
              required
            >
              {byOptions.length === 0 && (
                <option value="">
                  No eligible recorder available
                </option>
              )}

              {byOptions.map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                >
                  Received by: {option.label}
                </option>
              ))}
            </select>
          ) : byOptions.length ? (
            <span>
              Received by:{" "}
              <strong>{byOptions[0].label}</strong>
            </span>
          ) : (
            <span className={styles.error}>
              Your login is not linked to an active IM or rig
              team member. Ask an admin to link you.
            </span>
          )}

          <input
            name="expected"
            type="number"
            min="0"
            step="1"
            placeholder="Expected count (optional)"
            aria-label="Expected count"
          />

          <input
            name="note"
            placeholder="Note (optional)"
            aria-label="Note"
          />

          <button type="submit" disabled={!canReceive}>
            Receive items
          </button>
        </div>

        {one(sp.done) && (
          <p className={styles.ok} role="status">
            Received {one(sp.done)} item(s) into stock.
          </p>
        )}
        {one(sp.done) && one(sp.batch) && <ReceivedList batch={one(sp.batch)} />}

        {one(sp.mismatch) && (
          <p className={styles.error} role="alert">
            {one(sp.mismatch)} It was recorded on each
            item&apos;s history.
          </p>
        )}

        {one(sp.error) && (
          <p className={styles.error} role="alert">
            {one(sp.error)}
          </p>
        )}

        <Link href="/handover/send">
          Send items instead →
        </Link>
      </form>
    </main>
  );
}