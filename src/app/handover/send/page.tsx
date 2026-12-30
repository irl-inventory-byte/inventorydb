import { TicketIssueFields, TicketRecipient } from "./TicketForm";
import HeldAccessories from "@/app/qc-tracker/HeldAccessories";
import { heldAccessories } from "@/lib/qc-return";
import { canCorrectRecipient, recipientProfile } from "./recipient";
import Link from "next/link";
import { actorOptions, allowedActors, defaultActor } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { STATUS_LABELS, one } from "@/lib/labels";
import type { QcCheck, Role, Status } from "@/lib/schema";
import { SEND_ROLES, canSeeType, handoverStoreFor } from "@/lib/access";
import styles from "../form.module.css";
import SendForm from "./SendForm";
import SendScanFields from "./SendScanFields";
import { ticketCutoff, allocationVersion, currentAllocations, canIssue, handoverConflict, handoverOwner } from "@/lib/qc-cycle";
import { replacementSend } from "@/lib/qc-swaps";
import { redirect } from "next/navigation";
import { rigCondition, latestQcMap } from "@/lib/rig-state";
import { rigHomeHub, rigTeamHub, productivityTeamHub } from "@/lib/rig-hub";
import HardwareSendFields from "./HardwareSendFields";
import QcSendFields from "./QcSendFields";
import SendToFields from "./SendToFields";
import { personHasRole, secondaryByPerson } from "@/lib/roles";
import { mobileAliases } from "@/lib/scan";
import BackLink from "../../BackLink";
import { activeFieldPerson, matchesBookedOfficer, rigList } from "@/lib/qc-tracker";
import QcSendActions from "./QcSendActions";
import { getStore } from "@/lib/store";
import { canManageDemoRigs, demoRigManagers, isDemoRigManager, sendableToRsm } from "@/lib/rsm";

// The Send to list, grouped so it is easy to scan. What each group means is in the hint under the field.
const GROUP_LABELS: Record<string, string> = {
  im: "Inventory managers (IM)",
  ifo: "Couriers (IFO)",
  fo: "Field officers (FO)",
  rig: "Rig team",
  qc: "QC team",
  hardware: "Hardware team",
  internal: "Internal",
  rsm: "RSM (demo rigs)",
};

// Who each sender can send to. The full rig rules are checked on save (lib/handover.ts).
const SEND_TO: Record<string, Role[]> = {
  admin: ["im", "ifo", "fo", "rig", "qc", "hardware", "internal"],
  im: ["im", "ifo", "fo", "rig", "qc", "internal"],
  internal: ["im", "ifo", "fo", "rig", "qc", "internal"], // works like an IM
  rig: ["im", "ifo", "fo", "rig", "internal"],
  qc: ["im", "qc"], // QC pass → IM, transfer → another QC person. Fail no longer sends anywhere from
  // here — it just flags the rig. Handing a failed rig to hardware is its own step: see /qc/handover.
  // demo rigs: back to a demo rig manager (whatever their role, listed under "internal" below), to another
  // RSM, or to QC if faulty (lib/rsm.ts)
  rsm: ["internal", "rsm", "qc"],
  hardware: ["im", "hardware"], // repaired → IM, or a transfer to another hardware person (R&D and Dead: nobody)
};

// QC and hardware teams send the rigs they are holding.
const HELD: Partial<Record<Role, Status>> = { qc: "with_qc", hardware: "with_hardware", rsm: "with_rsm" };

export default async function SendPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole(...SEND_ROLES);
  const sp = await searchParams;
  const store = handoverStoreFor(user.role);
  const seesRigs = canSeeType(user.role, "rig");
  const [people, hubs, users, items, qcChecks] = await Promise.all([
    store.list("people"),
    store.list("hubs"),
    store.list("users"),
    store.list("items"),
    seesRigs ? store.list("qc_checks") : Promise.resolve([] as QcCheck[]),
  ]);
  const latestQc = latestQcMap(qcChecks);
  const held = HELD[user.role as Role];
  // Power Bank: Brand, Model, Capacity, saved as JSON on `attributes` (see PowerBankAddForm). Shown
  // while scanning the same way a rig's condition is, below.
  const powerBankDetail = (raw: string): string | undefined => {
    try {
      const a = JSON.parse(raw || "{}") as Record<string, unknown>;
      const parts = [a.brand, a.model, a.capacity].map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean);
      return parts.length > 0 ? parts.join(" · ") : undefined;
    } catch {
      return undefined;
    }
  };
  // An RSM sees only the demo rigs with them, not other RSMs' rigs.
  const isRsm = user.role === "rsm";
  const sendable = isRsm ? items.filter((i) => i.item_type === "rig" && i.current_holder === user.personId) : items;
  // Admin / demo rig manager: demo rigs (IC-D…) with the internal team can go straight to an RSM, so they scan as
  // sendable (no hub check: they're with a person, not at a hub). Any other recipient is refused by planSend.
  const demoToRsm = !held && canManageDemoRigs(user, people);
  const scanItems = sendable.map((i) => {
    const demo = demoToRsm && i.status !== "in_stock" && sendableToRsm(i);
    return {
    id: i.item_id,
    confirmReceipt: ["im","admin"].includes(user.role) && i.item_type === "rig" && i.status === "pending" && ["pass","repaired"].includes(latestQc.get(i.item_id) ?? ""),
    status: demo ? ("in_stock" as Status) : i.status,
    hub: demo ? "" : i.current_hub,
    type:
      i.item_type === "rig" || i.item_type === "mobile" || i.item_type === "power_bank" ? i.item_type : "sd_card",
    // Mobiles can be scanned by IMEI, Asset Tag or Serial.
    ...(i.item_type === "mobile" && { aliases: mobileAliases(i.attributes) }),
    // Rigs show their condition while scanning, e.g. "QC passed · Idle" or "Repaired · Ready for field".
    // (Not for the hardware team: they only see where the rig is, e.g. "With hardware team".)
    ...(i.item_type === "rig" && user.role !== "hardware" && { note: rigCondition(i.status, latestQc.get(i.item_id)).label }),
    // Power banks show their brand/model/capacity while scanning, e.g. "Portronics · 20000 20000mAh".
    ...(i.item_type === "power_bank" && powerBankDetail(i.attributes) && { note: powerBankDetail(i.attributes) }),
    ...(demo && { note: `Demo rig, with ${people.find((p) => p.person_id === i.current_holder)?.name || i.current_holder || "internal team"} · only to an RSM` }),
  };
  });
  const hubName = new Map(hubs.map((h) => [h.hub_id, h.name]));
  const recipients = people.filter((p) => p.active !== "false").sort((a, b) => a.name.localeCompare(b.name));
  const byOptions = allowedActors(
    user,
    actorOptions(people, users, (id) => hubName.get(id) ?? id, ["im", "rig", "qc", "hardware", "internal", "rsm"]),
  );
  const activeHubs = hubs.filter((h) => h.active !== "false").sort((a, b) => a.name.localeCompare(b.name));
  // QC and hardware teams always work at Bangalore.
  const bangaloreHub = rigHomeHub(hubs);
  const bangalore = bangaloreHub ? { id: bangaloreHub.hub_id, name: bangaloreHub.name } : undefined;
  // The rig team's own location — undefined (not Bangalore) if that hub hasn't been added yet —
  // SendToFields then shows an error instead of silently using Bangalore.
  const rigTeamHubRow = rigTeamHub(hubs);
  const rigTeam = rigTeamHubRow ? { id: rigTeamHubRow.hub_id, name: rigTeamHubRow.name } : undefined;
  // The productivity team's own location — a separate hub from the rig team's (see lib/rig-hub.ts).
  const productivityTeamHubRow = productivityTeamHub(hubs);
  const productivityTeam = productivityTeamHubRow
    ? { id: productivityTeamHubRow.hub_id, name: productivityTeamHubRow.name }
    : undefined;

  // Start at the IM's own hub. Someone with no hub (an admin) starts where most cards are in stock.
  const stockByHub = new Map<string, number>();
  for (const i of items) if (i.status === "in_stock") stockByHub.set(i.current_hub, (stockByHub.get(i.current_hub) ?? 0) + 1);
  const fullest = [...stockByHub.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const isActive = (id?: string) => !!id && activeHubs.some((h) => h.hub_id === id);
  const myHub = people.find((p) => p.person_id === user.personId)?.hub;
  const defaultFromHub = isActive(myHub)
    ? myHub!
    : isActive(fullest)
      ? fullest!
      : (activeHubs.find((h) => h.is_central === "true")?.hub_id ?? activeHubs[0]?.hub_id ?? "");

  // A person shows under their People role AND under their login's secondary role (e.g. an IM who is also QC).
  const secondary = secondaryByPerson(users);
  // A person's city: the City of their hub, or the hub's name when City is blank (for the FO city filter).
  const hubCityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  // Categories with the people in each, for the two-step picker. Empty categories are left out.
  // Sending to an RSM: only Admin and the demo rig managers (lib/rsm.ts).
  const sendTo = [...(SEND_TO[user.role] ?? []), ...(canManageDemoRigs(user, people) && !isRsm ? (["rsm"] as Role[]) : [])];
  const personGroups = sendTo.map((role) => ({
    role,
    label: isRsm && role === "internal" ? "Demo rig managers" : (GROUP_LABELS[role] ?? role),
    people: recipients
      // An RSM returns demo rigs to a demo rig manager (ticked on the People page), whatever their role; the
      // RSM and QC groups are the usual people of that role (never the RSM themselves, below).
      .filter((p) => (isRsm && role === "internal" ? isDemoRigManager(people, p.person_id) : personHasRole(p, role, secondary)))
      // A QC or hardware person transfers to ANOTHER person of their team, never to themselves.
      .filter((p) => !((user.role === "qc" || user.role === "hardware") && role === user.role && p.person_id === user.personId))
      .filter((p) => !(isRsm && role === "rsm" && p.person_id === user.personId))
      .map((p) => ({
        id: p.person_id,
        label: `${p.name} (${hubName.get(p.hub) ?? p.hub})${p.linked_user ? ` — ${p.linked_user}` : ""}`,
        city: hubCityOf.get(p.hub) ?? "",
      })),
  })).filter((g) => g.people.length > 0);

  // Opened from the QC checkout tracker ("Assets handover"): the booking's rigs, its FO and the FO's hub are
  // filled in; the send then marks the booking "Assets issued" (sendCards).
  const booked = !held && one(sp.qcBooking)
    ? currentAllocations(await getStore().list("qc_tracker"), qcChecks).find((r) => r.booking_id === one(sp.qcBooking) && !r.cancel_at)
    : undefined;
  const qcBooking = booked?.issued_at ? booked.handover_owner ? replacementSend(booked) : undefined : booked;
  if (one(sp.qcBooking) && (!qcBooking || !canIssue(qcBooking))) redirect("/qc-tracker?view=im&error=Booking+is+no+longer+ready+to+issue");
  const conflict = qcBooking && handoverConflict(qcBooking, handoverOwner(user));
  if (conflict && user.role !== "admin") redirect(`/qc-tracker?${new URLSearchParams({ view: "im", error: conflict })}`);
  const qcRigs = qcBooking ? rigList(qcBooking) : [];
  const qcFromHub = items.find((i) => i.item_id === qcRigs[0])?.current_hub;
  const qcFo = qcBooking ? recipients.find(p => matchesBookedOfficer(qcBooking, p)) : undefined;
  const editable = !!qcBooking && !booked?.issued_at && canCorrectRecipient(qcBooking,user);
  if (qcBooking && !["im", "admin"].includes(user.role)) redirect("/?denied=1");
  if (qcBooking && !qcFo && !editable) {
    redirect(`/qc-tracker?${new URLSearchParams({view:"im", error:"The booked FO does not match an active field officer. Check the ticket and Manage people before sending."})}`);
  }

  const toPerson = people.find((p) => p.person_id === one(sp.person))?.name ?? one(sp.person);
  const toHubName = hubName.get(one(sp.hub)) ?? one(sp.hub);
  const status = STATUS_LABELS[one(sp.status) as Status] ?? one(sp.status);

  return (
    <main className={styles.page}>
      <p className={styles.back}>
        {qcBooking ? <Link href={`/qc-tracker?view=im#im-${encodeURIComponent(qcBooking.booking_id)}`}>← Back to this ticket</Link> : <BackLink />}
      </p>
      <h1>Send items</h1>

      {qcBooking && (
        <p className={styles.hint} style={{ fontWeight: 600 }}>
          {booked?.issued_at ? "Replacement only · " : ""}Ticket {qcBooking.booking_id} · {qcBooking.fo_name} · {qcRigs.join(", ")}.
          Only these rigs can be issued on this ticket. If QC changed the allocation, update the ticket first.
        </p>
      )}
      {qcBooking && <HeldAccessories name={qcBooking.fo_name}
        items={(await heldAccessories(store, [qcBooking], qcChecks, items)).get(qcBooking.booking_id)} />}
      <SendForm ticket={qcBooking ? {
        version:allocationVersion(qcBooking), bookedId:qcBooking.fo_id, bookedName:qcBooking.fo_name,
        rigs:qcRigs, editable, options:recipients.filter(p=>activeFieldPerson(p) && (editable || p === qcFo)).map(recipientProfile),
      } : undefined} desk={!qcBooking && !user.viewOnly && (user.role === "im" || user.role === "admin")}>
        {qcBooking && <input type="hidden" name="qcBooking" value={qcBooking.booking_id} />}
        <div className={styles.field}>
          <label className={styles.label} htmlFor="by">
            Sent by
          </label>
          <div className={styles.control}>
            {user.role === "admin" ? (
              <>
                <select id="by" name="by" defaultValue={defaultActor(user)} required>
                  {byOptions.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <p className={styles.hint}>
                  As an admin you can send on behalf of anyone. Your own sign-in is always saved on the record too.
                </p>
              </>
            ) : byOptions.length ? (
              <>
                <strong id="by">{byOptions[0].label}</strong>
                <p className={styles.hint}>Handovers are recorded under your name.</p>
              </>
            ) : (
              <p className={styles.error}>
                Your login is not linked to an active person in People, so you can&apos;t send yet. Ask an admin to link you on the Users screen.
              </p>
            )}
            {isRsm && !people.some((p) => p.person_id === user.personId && p.role === "rsm") && (
              <p className={styles.error}>
                You are signed in as RSM, but your login is not linked to an RSM person in People, so no demo rigs
                are with you. Ask an admin to add you in People with role RSM and link your login on the Users screen,
                or switch back to your Admin role to send demo rigs to an RSM.
              </p>
            )}
          </div>
        </div>

        <SendScanFields
          key={qcBooking?.booking_id ?? "regular"}
          hubs={activeHubs.map((h) => ({ id: h.hub_id, name: h.name }))}
          defaultHub={isActive(qcFromHub) ? qcFromHub! : defaultFromHub}
          initialScan={qcRigs.length ? `${qcRigs.join("\n")}\n` : undefined}
          items={scanItems}
          held={held}
          // An RSM's box lists only the demo rigs with them, so any other rig would read "not found".
          unknownHint={isRsm ? "not with you: Admin or a demo rig manager must send it to you, and you receive it first" : undefined}
        />

        {qcBooking ? (
          <>
            <TicketRecipient />
            <div className={styles.field}>
              <label className={styles.label} htmlFor="hub">Send to (location)</label>
              <div className={styles.control}>
                <select name="hub" id="hub" required defaultValue={qcFo && isActive(qcFo.hub) ? qcFo.hub : qcBooking.hub}>
                  <option value="">Select a location</option>
                  {activeHubs.map(h => <option key={h.hub_id} value={h.hub_id}>{h.name}</option>)}
                </select>
              </div>
            </div>
            <TicketIssueFields />
          </>
        ) : user.role === "qc" ? (
          <QcSendFields groups={personGroups} hubs={activeHubs.map((h) => ({ id: h.hub_id, name: h.name }))} bangalore={bangalore} />
        ) : user.role === "hardware" ? (
          <HardwareSendFields groups={personGroups} hubs={activeHubs.map((h) => ({ id: h.hub_id, name: h.name }))} bangalore={bangalore} />
        ) : (
          <SendToFields
            key="regular"
            groups={personGroups}
            hubs={activeHubs.map((h) => ({ id: h.hub_id, name: h.name }))}
            allowInternal={!held && !isRsm}
            bangalore={bangalore}
            rigTeam={rigTeam}
            productivityTeam={productivityTeam}
            alwaysBangalore={false}
          />
        )}

        {seesRigs && user.role !== "qc" && (
          <p className={styles.hint}>
            {isRsm
              ? `Demo rigs: only the rigs with you can be sent — back to a demo rig manager (${demoRigManagers(people).map((p) => p.name).join(", ") || "none set yet: ask an admin"}), who receives them into stock; straight to another RSM, who receives them; or to the QC team if a rig is faulty (say what is wrong in Notes).`
              : user.role === "hardware"
              ? "Rigs: Repaired → an IM (it is then Ready for field). Send to hardware → another hardware person. R&D or Dead → the rig leaves service."
              : "Rigs: QC passed or repaired → FO, IFO or RSM (demo rig; Admin and demo rig managers only). QC pending or failed → QC team only."}
          </p>
        )}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="note">
            Notes
          </label>
          <div className={styles.control}>
            <textarea id="note" name="note" rows={3} className={styles.textarea} />
            <p className={styles.hint}>The checkout date and time are recorded automatically when you press Send.</p>
          </div>
        </div>

        {qcBooking ? (
          <QcSendActions
            key={qcBooking.booking_id}
            cutoff={ticketCutoff(qcBooking)}
            initialNow={new Date().getTime()}
          />
        ) : (
          <div className={styles.actions}>
            <button type="submit">Send items</button>
            <Link href="/handover/receive">Receive items instead →</Link>
          </div>
        )}

        {one(sp.done) && one(sp.outcome) && (
          <p className={`${styles.ok} ${styles.result}`}>
            Marked {one(sp.done)} rig(s) as {one(sp.outcome) === "dead" ? "Dead / Retired" : "R&D"}.
          </p>
        )}
        {one(sp.done) && one(sp.status) === "qc_fail" && (
          <p className={`${styles.ok} ${styles.result}`}>
            Marked {one(sp.done)} rig(s) as QC fail. They stay with you for now — hand them to the hardware team
            from <Link href="/qc/handover">Handover to hardware</Link> when you&apos;re ready.
          </p>
        )}
        {one(sp.done) && !one(sp.outcome) && one(sp.status) !== "qc_fail" && (
          <p className={`${styles.ok} ${styles.result}`}>
            Sent {one(sp.done)} item(s) to {toPerson} at {toHubName}. Status: {status}.{" "}
            {one(sp.batch) && <Link href={`/handover/receipt/${one(sp.batch)}`}>View / print receipt →</Link>}
          </p>
        )}
        {one(sp.error) && <p className={`${styles.error} ${styles.result}`}>{one(sp.error)}</p>}
        {["im","admin","qc"].includes(user.role) && !user.viewOnly && /^IC-\d{1,32}$/.test(one(sp.move) || "") &&
          <Link href={`/qc-tracker?view=${user.role === "qc" ? "qc" : "im"}&move=${encodeURIComponent(one(sp.move) || "")}#reassign`}>
            Review and reassign {one(sp.move)} in the tracker →
          </Link>}
      </SendForm>
    </main>
  );
}
