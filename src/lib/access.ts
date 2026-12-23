import { ROLES, type Item, type Role } from "./schema";
import { getStore } from "./store";

/**
 * WHO CAN SEE AND DO WHAT. Change access here; every page uses these rules.
 *
 *              SD cards   Rigs   Mobiles   Send/receive   Add items   Hardware   QC
 *   Admin        yes      yes     yes         yes           yes        yes      yes
 *   IM           yes      yes     yes         yes           yes        yes      yes
 *   FO           yes      yes     yes          -             -          -        -
 *   Rig team     yes       -       -          yes           yes         -        -
 *   IFO          yes       -      yes          -             -          -        -
 *   Hardware      -       yes      -        send only       -         yes       -
 *   QC            -       yes      -        send only       -          -       yes
 *   Internal     yes      yes     yes         yes           -          -        -   (works like an IM for send / receive)
 *   IC           yes      yes     yes       send only       -          -        -   (sends only to an FO, always Bangalore → Bangalore; see /ic/transfer)
 *   RSM           -       yes      -          yes           -          -        -   (demo rigs only: receives rigs sent to them, sends them back to a demo rig manager, to another RSM, or to QC if faulty)
 *
 * Mobiles: Admin and IM add them (scan the IMEI; details load from the mobile sheet). They are sent and
 * received like SD cards, between IMs, FOs, IFOs and the internal team (the rig, QC and hardware teams
 * don't hand them over). They never show in SD card or rig counts.
 *
 * Rig route: IM → QC team. QC pass → IM; QC fail → hardware team → IM → QC again.
 * An IM can send a rig to an FO or IFO only when its latest QC result is Pass.
 */

// NOTE: "power_bank" added back here because other pages (dashboard/page.tsx, inventory/page.tsx) in
// your deployed app already reference it as an ItemType — this repo clone never had the feature, so it
// was dropped when access.ts was fully replaced earlier. See the POWER_BANK_ADD_ROLES note above.
export const ITEM_TYPES = ["sd_card", "rig", "mobile", "power_bank"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

/** SD cards and rigs (e.g. for views that are only about them). */
export const CORE_TYPES: readonly ItemType[] = ["sd_card", "rig"];

/** Can add mobiles. */
export const MOBILE_ADD_ROLES: Role[] = ["admin", "im"];
/** Can add power banks. NOTE: guessed to match MOBILE_ADD_ROLES — this repo clone never had the power
 *  bank feature, so this export was missing after an earlier full-file replacement of this file.
 *  Double-check against whatever role list power-bank-actions.ts actually used before, and fix this
 *  if it's wrong (e.g. if rig team should also be able to add power banks). */
export const POWER_BANK_ADD_ROLES: Role[] = ["admin", "im"];

// NOTE: power_bank added to admin/im/fo (and internal/ic, to match mobile) as a best-effort guess so the
// type isn't invisible anywhere it used to appear — this repo clone never had the feature, so there's no
// ground truth here. If power banks should NOT show for some of these roles, trim this list to match.
const TYPES_FOR: Record<Role, readonly ItemType[]> = {
  admin: ["sd_card", "rig", "mobile", "power_bank"],
  im: ["sd_card", "rig", "mobile", "power_bank"],
  fo: ["sd_card", "rig", "mobile", "power_bank"],
  rig: ["sd_card"],
  ifo: ["sd_card", "mobile"],
  hardware: ["rig"],
  qc: ["rig"],
  internal: ["sd_card", "rig", "mobile", "power_bank"], // internal team: works like an IM for send / receive, mobiles included
  ic: ["sd_card", "rig", "mobile", "power_bank"], // IC: sends only to an FO, from Bangalore stock (see /ic/transfer)
  rsm: ["rig"], // RSM: demo rigs only (lib/rsm.ts)
  viewer: ["sd_card", "rig", "mobile", "power_bank"], // view only: sees what an admin sees (lib/authz.ts)
};

/** Every role that can sign in and look around (dashboard, inventory, receipts). */
export const VIEW_ROLES: Role[] = ["admin", "im", "fo", "rig", "hardware", "qc", "internal", "ic", "rsm"];
/** Sees the Inventory list (tile and Dashboard tab). Hardware and Internal teams do not. */
export const INVENTORY_ROLES: Role[] = ["admin", "im", "fo", "rig", "qc"];
/** Can send and receive items, and see My dashboard. */
export const HANDLER_ROLES: Role[] = ["admin", "im", "rig", "internal"];
/** Can open the Item status tile (counts of every item's last status, Excel download). */
export const ITEM_STATUS_ROLES: Role[] = ["admin", "im", "internal"];
/** Can open My dashboard. */
// RSM logins get only the "My demo rigs" phone scan page (user, 2026-12-21): scan to take, scan to return. No send /
// receive forms, dashboards, receipts list, audit or inventory.
export const MY_DASHBOARD_ROLES: Role[] = ["admin", "im", "rig", "qc", "hardware", "internal", "ic"];
export const NOT_RSM: Role[] = ROLES.filter((r) => r !== "rsm");
export const RSM_TILES = ["/rsm"];
/** Can open Receive items. QC and hardware teams receive only rigs sent to them (lib/handover.ts). */
export const RECEIVE_ROLES: Role[] = ["admin", "im", "rig", "qc", "hardware", "internal", "rsm"];
/** Can open Send items. QC and hardware teams send only rigs they hold (rules in lib/handover.ts). IC
 *  uses its own dedicated Transfer page (/ic/transfer) instead of the general Send items page. */
export const SEND_ROLES: Role[] = ["admin", "im", "rig", "qc", "hardware", "internal", "rsm"];
/** Can open the IC Transfer page (/ic/transfer): send items to an FO, Bangalore → Bangalore. */
export const IC_TRANSFER_ROLES: Role[] = ["admin", "ic"];
/** Can add new items to the inventory. */
export const ADD_ROLES: Role[] = ["admin", "im", "rig"];
/** Can record hardware updates on a rig. */
export const HARDWARE_ROLES: Role[] = ["admin", "im", "hardware"];
/** Can record QC results on a rig. */
export const QC_ROLES: Role[] = ["admin", "im", "qc"];

/** An item's type. Older rows without a type are SD cards. */
export function itemType(item: Pick<Item, "item_type">): ItemType {
  return item.item_type === "rig" || item.item_type === "mobile" || item.item_type === "power_bank"
    ? item.item_type
    : "sd_card";
}

/** The item types this role may see, in display order. */
export function allowedTypes(role: Role | undefined): readonly ItemType[] {
  return (role && TYPES_FOR[role]) || [];
}

export function canSeeType(role: Role | undefined, type: ItemType): boolean {
  return allowedTypes(role).includes(type);
}

/**
 * The store as this role sees it: items and events of other types are
 * hidden everywhere (lists, lookups, scans, history).
 *
 * `only` narrows further to one type (the "SD cards / Rigs / Mobiles" switch),
 * and is ignored if the role may not see that type.
 */
export function storeFor(role: Role | undefined, only?: string) {
  const allowed = allowedTypes(role);
  const narrowed =
    only && (allowed as readonly string[]).includes(only)
      ? [only as ItemType]
      : allowed;
  return getStore().forTypes(narrowed);
}

/** Every type this role may see (same as storeFor without a type). */
/**
 * The store for Send and Receive: same types this role may see (storeFor without narrowing to one type).
 * The internal team sends and receives SD cards, rigs and mobiles, same as an IM.
 */
export function handoverStoreFor(role: Role | undefined) {
  return getStore().forTypes(allowedTypes(role));
}

export function storeForAll(role: Role | undefined) {
  return getStore().forTypes(allowedTypes(role));
}

/** Reads ?type= from the address bar: "sd_card", "rig", "mobile" or "" for all. */
export function typeParam(value: string | undefined, role: Role | undefined): ItemType | "" {
  return value && canSeeType(role, value as ItemType) ? (value as ItemType) : "";
}
