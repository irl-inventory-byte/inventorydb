// Sheet tabs and their columns. The first column of each tab is its key.
// Adding a column here and running `npm run init:sheet` extends the sheet header.

export const TABS = {
  items: [
    "item_id",
    "item_type",
    "home_hub",
    "current_hub",
    "status",
    "current_holder",
    "last_event_id",
    "updated_at",
    "attributes", // JSON of type-specific fields (serial, brand, model, ...)
    "prism_no",
    "brand",
    "model", // SD card model name
    "price",
    "sub_team", // only meaningful while status is "with_rig": "rig" | "productivity" — chosen at SEND time
    // (same person can send to either team on different days, so this isn't a fixed property of the
    // person — see dashboard/page.tsx's "With rig team" tile and lib/handover.ts's planSend). "" otherwise.
  ],
  events: [
    "event_id",
    "batch_id",
    "item_id",
    "action",
    "from_person",
    "to_person",
    "hub",
    "status_after",
    "occurred_at",
    "recorded_at",
    "recorded_by",
    "note",
    "from_id", // person_id (or admin email) behind from_person, stays stable if a name changes
    "to_id",
    "from_hub", // the hub the card was at before this step (`hub` is where it is after)
  ],
  // mobile: 10 digits, required for new/edited people. demo_rig_manager: "true" when an admin ticked the person as a
  // demo rig manager (may send rigs to RSMs, RSMs send them back to them; lib/rsm.ts), blank otherwise.
  people: ["person_id", "name", "role", "hub", "linked_user", "active", "mobile", "demo_rig_manager"],
  hubs: ["hub_id", "name", "city", "is_central", "active", "parent_hub"], // parent_hub: the hub this one sits under, blank for a top-level hub
  item_types: ["type", "fields"],
  users: ["email", "role", "person_id", "active", "secondary_role"], // secondary_role: optional 2nd role the login can switch to
  status_limits: ["status", "max_days"],
  deletions: [
    "deletion_id",
    "deleted_at",
    "deleted_by_email",
    "deleted_by_name",
    "item_id",
    "prism_no",
    "brand",
    "model",
    "price",
    "attributes",
    "status",
    "current_hub",
    "current_holder",
    "home_hub",
    "events_deleted",
    "reason",
    "history_json",
  ],
  // Rig items only: work done by the hardware team, one row per update.
  hardware_updates: [
    "update_id",
    "item_id",
    "recorded_at",
    "recorded_by", // login email
    "recorded_by_name",
    "update_type", // e.g. Repair, Part replaced, Inspection
    "comment",
  ],
  // Rig items only: QC results, one row per check. The latest row is the rig's QC status.
  qc_checks: [
    "check_id",
    "item_id",
    "recorded_at",
    "recorded_by", // login email
    "recorded_by_name",
    "qc_status", // qc_pending | pass | fail | repaired
    "comment",
  ],
  // Unknown rigs: reports of where a rig was seen, by whom, why, with a small photo. One row per report.
  rig_reports: [
    "report_id",
    "item_id",
    "recorded_at",
    "recorded_by", // login email
    "recorded_by_name",
    "location",
    "reason",
    "photo", // small JPEG as a data: URL (shrunk on the phone to fit one sheet cell), or blank
    "hub_id", // the location chosen from the hubs list (location = its name)
    "role", // role of the person the rig is with, e.g. fo
    "person_id", // the person the rig is with (People tab)
    "person_name",
  ],
  // Investigation notes for lost (or broken) items: a free-text note per entry, oldest first,
  // shown on the Lost items page. One row per note added.
  lost_notes: ["note_id", "item_id", "note", "recorded_at", "recorded_by", "recorded_by_name"],
  // Photo/PDF proof attached when an item is reported lost/broken by scan (see lost/ReportLostScan.tsx
  // and lost/actions.ts's reportLostScan). One row per item reported in that submission. Shown as a
  // column on the Lost items page, next to the investigation notes.
  lost_attachments: ["attachment_id", "item_id", "recorded_at", "recorded_by", "recorded_by_name", "photo", "pdf"],
  // City/Hub Audit confirmations: someone physically checked that an in-stock item is really
  // there. Doesn't change status or location — just a log entry, shown in the item's History.
  audits: ["audit_id", "item_id", "audited_at", "audited_by", "audited_by_name"],
  // Small flat key/value store for admin-set overrides, e.g. a manual storage-breakdown number for
  // the Broken dashboard tile when item attributes don't reliably have it. One row per key.
  settings: ["key", "value", "updated_at", "updated_by", "updated_by_name"],
  // Audit log of admin edits to past receipts: who changed what, and when.
  receipt_edits: [
    "edit_id",
    "edited_at",
    "edited_by_email",
    "edited_by_name",
    "batch_id",
    "field",
    "old_value",
    "new_value",
  ],
  // One row per handover receipt emailed out: whether the person who received the items has
  // acknowledged them yet. Created when the receipt email is sent, updated when they click
  // Yes/No in that email (see lib/acknowledgment.ts).
  acknowledgments: [
    "ack_id",
    "batch_id",
    "action", // check_out | receive — which kind of handover this was
    "token", // secret, in the email link; the only way to answer
    "to_id", // person_id of the person who must acknowledge (who now holds the items)
    "to_person",
    "from_id", // person_id of whoever handed the items over (named in the acknowledgment wording)
    "from_person",
    "item_count",
    "created_at",
    "answer", // "" (not yet answered) | "yes" | "no"
    "answered_at",
  ],
  // "SD Card Duration Hour" details, filled in from the IM SD card details and Rig team SD card
  // details pages (see src/app/sd-details). A copy is also forwarded to the matching Google Apps
  // Script form (see those pages' actions); `forwarded` records whether that copy went through.
  sd_card_durations: [
    "record_id",
    "team", // "im" | "rig" — which of the two forms this came from
    "sub_team", // only when team "rig": "rig" | "productivity" — which hub actually sent it. "" for IM entries.
    "card_date", // SD CARD DATE, YYYY-MM-DD
    "team_member", // IM name (im form) or Rig/Productivity team member name (rig form)
    "fo_ifo", // FO / IFO name
    "ic_name",
    "ic_number", // free text, expected to start with "IC-"
    "city",
    "serial", // SD card serial number / asset tag
    "duration", // DU_TIME, HH:MM:SS
    "failed_hours", // how much of the duration failed/was unusable, HH:MM:SS — optional, "" if none
    "failed_raw_clips", // how many of the raw clips failed/were unusable — optional, "" if none
    "raw_clips", // No. of raw clips
    "recorded_by", // login email
    "recorded_by_name",
    "recorded_at",
    "forwarded", // "yes" | "no: <reason>" — whether the copy sent to the Google Script succeeded
  ],
  // Manual flags shown in the dashboard's "Needs attention" section, alongside the automatic delayed-card
  // table — a free-text note anyone can add (e.g. "Chase city X about missing cards"), with who added it
  // and an optional "by when" date. Marked done rather than deleted, so there's a record of what was raised.
  attention_notes: [
    "note_id",
    "note",
    "due_date", // "by when", YYYY-MM-DD — optional, "" if none given
    "status", // "open" | "done"
    "recorded_at",
    "recorded_by", // login email
    "recorded_by_name",
  ],
  // A note left against one specific delayed card, from the "Needs attention" drill-down (see
  // dashboard/actions.ts addDelayNote). item_type/person/sent_by are a snapshot of what the Needs
  // attention table showed at the time the note was added, so the log still reads correctly even
  // after the item moves on.
  delay_notes: [
    "note_id",
    "item_id",
    "item_type", // "SD card" | "Rig" | "Mobile" — as shown in Needs attention
    "person", // who the item was with when the note was added
    "sent_by", // who sent it to them
    "note",
    "recorded_at",
    "recorded_by", // login email
    "recorded_by_name",
  ],
  // One row per login: where it came from, for admins to review (src/app/admin/login-locations).
  login_locations: [
    "login_location_id",
    "email",
    "role",
    "latitude",
    "longitude",
    "address",
    "recorded_at",
  ],
  // Travel Desk (src/app/travel): one row per booking made for an IFO's trip or stay, with the kit they
  // carried. Amounts are rupees; the kit columns are counts ("" = none).
  travel_bookings: [
    "booking_id",
    "booking_date",
    "booked_by",
    "from_place",
    "to_place",
    "travel_stay",
    "mode",
    "amount",
    "sent_through",
    "ifo",
    "baggage_addon",
    "sd_card",
    "rigs",
    "power_bank",
    "ethernet",
    "apple_adapter",
    "android",
    "note",
    "recorded_at",
    "recorded_by",
    "recorded_by_name",
  ],
  // Travel Desk: any other spend (wallet top-ups, extra charges...), by where it was paid from.
  travel_expenses: [
    "expense_id",
    "expense_date",
    "sent_through",
    "amount",
    "ifo",
    "note",
    "recorded_at",
    "recorded_by",
    "recorded_by_name",
  ],
  // Hub Overview photos uploaded by IMs / admins: one row per photo of a room at a city's hub.
  hub_photos: ["photo_id", "city", "room", "photo", "recorded_at", "recorded_by", "recorded_by_name"],
  // QC checker tracker: one row per booking of rigs for an FO (Ops books → QC prepares → IM issues).
  // Every *_at is an IST timestamp and every *_by the name of who did that step ("" = not done yet).
  qc_tracker: [
    "booking_id",
    "hub",
    "fo_id",
    "fo_name",
    "fo_phone",
    "rigs",
    "kit",
    "note",
    "report_at",
    "business_at",
    "late_booking",
    "created_at",
    "created_by",
    "created_by_name",
    "rig_ids",
    "prep_at",
    "prep_by",
    "ready_at",
    "ready_by",
    "reported_at",
    "reported_by",
    "hand_at",
    "hand_by",
    "handover_owner",
    "handover_name",
    "issued_at",
    "issued_by",
    "issue_batch",
    "confirmed_at",
    "confirmed_by",
    "exit_at",
    "exit_by",
    "leave_at",
    "leave_by",
    "cancel_at",
    "cancel_by",
    "cancel_reason",
    "edit_count",
    "edit_reason",
    "edit_at",
    "late_comment",
    "late_comment_at",
    "late_comment_by",
    "updated_at",
    "returned_at",
    "release_log",
  ],
} as const;

export type TabName = keyof typeof TABS;

export const STATUSES = [
  "in_stock",
  "pending",
  "traveling",
  "with_fo",
  "with_rig",
  "with_internal",
  "pending_qc", // rigs only: sent to a QC team member, waiting for them to receive it
  "with_qc", // rigs only: with the QC team
  "pending_hardware", // rigs only: sent to the hardware team, waiting for them to receive it
  "with_hardware", // rigs only: with the hardware team for repair
  "lost",
  "damaged",
  "retired",
  "rnd", // rigs only: moved to R&D by the hardware team (out of service, like Dead)
  "pending_rsm", // demo rigs only: sent to an RSM, waiting for them to receive it
  "with_rsm", // demo rigs only: with an RSM (regional sales manager)
] as const;
export type Status = (typeof STATUSES)[number];

// Statuses where a card is out of an IM's hands and someone is expected to bring it back.
export const OUT_STATUSES: readonly Status[] = ["pending", "traveling", "with_fo", "with_rig", "with_internal"];

export const ACTIONS = [
  "check_out",
  "check_in",
  "receive",
  "report_lost",
  "report_damaged",
  "retire",
  "rnd", // the hardware team moved a rig to R&D
  "reassign_home_hub",
  "correct",
  "import",
] as const;
export type Action = (typeof ACTIONS)[number];

// "internal" = an internal person items can be handed to (no login).
export const ROLES = ["admin", "im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic", "rsm", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type Row = Record<string, string>;

export interface Item extends Row {
  item_id: string;
  item_type: string;
  home_hub: string;
  current_hub: string;
  status: Status;
  current_holder: string;
  last_event_id: string;
  updated_at: string;
  attributes: string;
  prism_no: string;
  brand: string;
  model: string;
  price: string;
}

export interface ItemEvent extends Row {
  event_id: string;
  batch_id: string;
  item_id: string;
  action: Action;
  from_person: string;
  to_person: string;
  hub: string;
  status_after: Status;
  occurred_at: string;
  recorded_at: string;
  recorded_by: string;
  note: string;
  from_id: string;
  to_id: string;
  from_hub: string;
}

// mobile is deliberately NOT listed as an explicit property here: Row's index signature
// (Record<string, string>) already types every column as string on access (person.mobile), without
// making it a required field on every Person object literal — which would otherwise break every test
// fixture that doesn't set it. (sub_team used to live here too; it's now on Item instead — see
// dashboard/page.tsx's "With rig team" tile and lib/handover.ts's planSend — because the same person
// can send to either team on different days, so it isn't a fixed property of the person.)
export interface Person extends Row {
  person_id: string;
  name: string;
  role: Role;
  hub: string;
  linked_user: string;
  active: string;
}

export interface Hub extends Row {
  hub_id: string;
  name: string;
  city: string;
  is_central: string;
  active: string;
  parent_hub: string;
}

export interface AppUser extends Row {
  email: string;
  role: Role; // primary role, required
  person_id: string;
  active: string; // blank counts as active
  secondary_role: string; // optional second role (blank = none); the person can switch to it
}

export interface Deletion extends Row {
  deletion_id: string;
  deleted_at: string;
  deleted_by_email: string;
  deleted_by_name: string;
  item_id: string;
  prism_no: string;
  brand: string;
  model: string;
  price: string;
  attributes: string;
  status: string;
  current_hub: string;
  current_holder: string;
  home_hub: string;
  events_deleted: string;
  reason: string;
  history_json: string;
}

export interface ReceiptEdit extends Row {
  edit_id: string;
  edited_at: string;
  edited_by_email: string;
  edited_by_name: string;
  batch_id: string;
  field: string;
  old_value: string;
  new_value: string;
}

export interface HardwareUpdate extends Row {
  update_id: string;
  item_id: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
  update_type: string;
  comment: string;
}

// "repaired" = the hardware team fixed it and sent it to an IM: ready for the field like a pass.
export const QC_STATUSES = ["qc_pending", "pass", "fail", "repaired"] as const;
export type QcStatus = (typeof QC_STATUSES)[number];

export interface QcCheck extends Row {
  check_id: string;
  item_id: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
  qc_status: QcStatus;
  comment: string;
}

export interface RigReport extends Row {
  report_id: string;
  item_id: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
  location: string;
  reason: string;
  photo: string;
  hub_id: string;
  role: string;
  person_id: string;
  person_name: string;
}

export interface LostNote extends Row {
  note_id: string;
  item_id: string;
  note: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
}

export interface LostAttachment extends Row {
  attachment_id: string;
  item_id: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
  photo: string; // small JPEG as a data: URL, or ""
  pdf: string; // a PDF as a data: URL, or ""
}

export interface Audit extends Row {
  audit_id: string;
  item_id: string;
  audited_at: string;
  audited_by: string;
  audited_by_name: string;
}

export interface Setting extends Row {
  key: string;
  value: string;
  updated_at: string;
  updated_by: string;
  updated_by_name: string;
}

export interface Acknowledgment extends Row {
  ack_id: string;
  batch_id: string;
  action: string;
  token: string;
  to_id: string;
  to_person: string;
  from_id: string;
  from_person: string;
  item_count: string;
  created_at: string;
  answer: string; // "" | "yes" | "no"
  answered_at: string;
}

export interface SdCardDuration extends Row {
  record_id: string;
  team: string; // "im" | "rig"
  sub_team: string; // "rig" | "productivity" (only set when team is "rig") | ""
  card_date: string;
  team_member: string;
  fo_ifo: string;
  ic_name: string;
  ic_number: string;
  city: string;
  serial: string;
  duration: string;
  failed_hours: string;
  failed_raw_clips: string;
  raw_clips: string;
  recorded_by: string;
  recorded_by_name: string;
  recorded_at: string;
  forwarded: string;
}

export interface AttentionNote extends Row {
  note_id: string;
  note: string;
  due_date: string; // "" if none given
  status: string; // "open" | "done"
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
}

export interface DelayNote extends Row {
  note_id: string;
  item_id: string;
  item_type: string;
  person: string;
  sent_by: string;
  note: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
}

export interface TravelBooking extends Row {
  booking_id: string;
  booking_date: string;
  booked_by: string;
  from_place: string;
  to_place: string;
  travel_stay: string;
  mode: string;
  amount: string;
  sent_through: string;
  ifo: string;
  baggage_addon: string;
  sd_card: string;
  rigs: string;
  power_bank: string;
  ethernet: string;
  apple_adapter: string;
  android: string;
  note: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
}

export interface HubPhoto extends Row {
  photo_id: string;
  city: string; // the hub city as shown on Hub Overview
  room: string; // e.g. "Kitchen"
  photo: string; // JPEG as a data: URL (shrunk in the browser)
  recorded_at: string;
  recorded_by: string; // login email
  recorded_by_name: string;
}

export interface QcBooking extends Row {
  booking_id: string;
  hub: string;
  fo_id: string;
  fo_name: string;
  fo_phone: string;
  rigs: string;
  /** Kit counts joined by ";" in KIT_PER_RIG order; blank = per-rig default. */
  kit: string;
  note: string;
  report_at: string;
  business_at: string;
  late_booking: string;
  created_at: string;
  created_by: string;
  created_by_name: string;
  rig_ids: string;
  prep_at: string;
  prep_by: string;
  ready_at: string;
  ready_by: string;
  reported_at: string;
  reported_by: string;
  hand_at: string;
  hand_by: string;
  handover_owner: string;
  handover_name: string;
  issued_at: string;
  issued_by: string;
  issue_batch: string;
  returned_at: string;
  release_log: string;
  confirmed_at: string;
  confirmed_by: string;
  exit_at: string;
  exit_by: string;
  leave_at: string;
  leave_by: string;
  cancel_at: string;
  cancel_by: string;
  cancel_reason: string;
  edit_count: string;
  edit_reason: string;
  edit_at: string;
  /** IC's reason the FO reported late (blank = none yet). */
  late_comment: string;
  late_comment_at: string;
  late_comment_by: string;
  updated_at: string;
}

export interface TravelExpense extends Row {
  expense_id: string;
  expense_date: string;
  sent_through: string;
  amount: string;
  ifo: string;
  note: string;
  recorded_at: string;
  recorded_by: string;
  recorded_by_name: string;
}

export interface LoginLocation extends Row {
  login_location_id: string;
  email: string;
  role: Role;
  latitude: string;
  longitude: string;
  address: string;
  recorded_at: string;
}

export interface TabRows {
  items: Item;
  events: ItemEvent;
  people: Person;
  hubs: Hub;
  item_types: Row;
  users: AppUser;
  status_limits: Row;
  deletions: Deletion;
  receipt_edits: ReceiptEdit;
  hardware_updates: HardwareUpdate;
  qc_checks: QcCheck;
  rig_reports: RigReport;
  acknowledgments: Acknowledgment;
  lost_notes: LostNote;
  lost_attachments: LostAttachment;
  audits: Audit;
  settings: Setting;
  sd_card_durations: SdCardDuration;
  attention_notes: AttentionNote;
  delay_notes: DelayNote;
  login_locations: LoginLocation;
  travel_bookings: TravelBooking;
  travel_expenses: TravelExpense;
  hub_photos: HubPhoto;
  qc_tracker: QcBooking;
}