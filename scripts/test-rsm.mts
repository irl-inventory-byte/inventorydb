import assert from "node:assert/strict";
import { planReceive, planReceiveHeld, planSend, type HandoverContext } from "../src/lib/handover";
import { readFileSync } from "node:fs";
import {
  DEMO_RIG_QC_FILTERS,
  DEMO_RIG_QC_LABELS,
  DEMO_RIG_STATE_FILTERS,
  DEMO_RIG_STATE_LABELS,
  canManageDemoRigs,
  cleanDemoRigFilters,
  demoRigManagers,
  demoRigRows,
  filterDemoRigs,
  isDemoRigManager,
  isRsmFaultSend,
  rsmFaultyRows,
} from "../src/lib/rsm";
import { rigState } from "../src/lib/rig-state";
import { planRsmReturn, planRsmTake, scannedId } from "../src/lib/rsm-scan";
import type { Hub, Item, Person, Role } from "../src/lib/schema";

// RSM demo rigs (lib/rsm.ts): who can send to an RSM, what can go, what an RSM can receive and send back.
const hubs: Hub[] = ["bangalore", "hyderabad"].map((id) => ({
  hub_id: id,
  name: id,
  city: id,
  is_central: id === "bangalore" ? "true" : "false",
  active: "true",
  parent_hub: "",
}));
// Demo rig managers are the people an admin ticked on the People page (demo_rig_manager = "true"), not a name.
const person = (id: string, name: string, role: Person["role"], hub: string, manager = false, active = "true"): Person => ({
  person_id: id,
  name,
  role,
  hub,
  linked_user: "",
  active,
  demo_rig_manager: manager ? "true" : "",
});
const people = [
  person("varun", "Varun Kamath", "internal", "bangalore", true),
  person("other-int", "Asha", "internal", "bangalore"),
  person("im-blr", "Bangalore IM", "im", "bangalore"),
  person("rsm-rahul", "Rahul S", "rsm", "hyderabad"),
  person("rsm-priya", "Priya M", "rsm", "bangalore"),
  person("qc-manju", "Manju", "qc", "bangalore"),
];
const item = (id: string, over: Partial<Item> = {}): Item => ({
  item_id: id,
  item_type: "rig",
  home_hub: "bangalore",
  current_hub: "bangalore",
  status: "in_stock",
  current_holder: "",
  last_event_id: "",
  updated_at: "",
  attributes: "",
  prism_no: "",
  brand: "",
  model: "",
  price: "",
  ...over,
});
let n = 0;
const ctx = (actor: string, senderRole: Role | "admin", loginRole: Role, qc: Record<string, string> = {}): HandoverContext => ({
  hubs,
  people,
  actorPersonId: actor,
  by: "x@x.com",
  now: "2026-12-17T10:15:00+05:30",
  newId: (p) => `${p}-${++n}`,
  senderRole,
  loginRole,
  qcStatus: new Map(Object.entries(qc)),
});
const toRahul = { recipient: "rsm-rahul", toHub: "hyderabad", fromHub: "bangalore", note: "" };

// Varun (internal login) and an admin can send a QC-passed or RTD rig to an RSM.
const byVarun = planSend([item("R1"), item("R2")], toRahul, ctx("varun", "internal", "internal", { R1: "pass", R2: "repaired" }));
assert.deepEqual(byVarun.errors, []);
assert.equal(byVarun.items[0].status, "pending_rsm");
assert.equal(byVarun.items[0].current_holder, "rsm-rahul");
assert.equal(byVarun.items[0].current_hub, "hyderabad");
const byAdmin = planSend([item("R1")], toRahul, ctx("admin@x.com", "admin", "admin", { R1: "pass" }));
assert.deepEqual(byAdmin.errors, []);

// Demo rigs (IC-D…) "With internal" (with Varun) go straight to an RSM, from any hub; other rigs with internal don't,
// and an IC-D rig with internal still can't go to anyone else (user, 2026-12-21).
const withVarun = (id: string) => item(id, { status: "with_internal", current_holder: "varun", current_hub: "Internal team" });
const demoSend = planSend([withVarun("IC-D1")], toRahul, ctx("admin@x.com", "admin", "admin", { "IC-D1": "pass" }));
assert.deepEqual(demoSend.errors, []);
assert.equal(demoSend.items[0].status, "pending_rsm");
assert.equal(demoSend.items[0].current_holder, "rsm-rahul");
assert.match(planSend([withVarun("R9")], toRahul, ctx("admin@x.com", "admin", "admin", { R9: "pass" })).errors.join(" "), /demo rigs \(IC-D…\)/);
assert.match(
  planSend([withVarun("IC-D2")], { recipient: "im-blr", toHub: "bangalore", fromHub: "bangalore", note: "" }, ctx("admin@x.com", "admin", "admin", { "IC-D2": "pass" })).errors.join(" "),
  /Only in-stock items/,
);

// Nobody else can send to an RSM, even an IM or another internal person.
assert.match(planSend([item("R1")], toRahul, ctx("im-blr", "im", "im", { R1: "pass" })).errors.join(" "), /Only Admin or a demo rig manager/);
assert.match(planSend([item("R1")], toRahul, ctx("other-int", "internal", "internal", { R1: "pass" })).errors.join(" "), /Only Admin or a demo rig manager/);

// Only QC-passed or RTD rigs; no SD cards, mobiles or power banks.
assert.match(planSend([item("R1")], toRahul, ctx("varun", "internal", "internal", { R1: "fail" })).errors.join(" "), /not ready to deploy/);
assert.match(planSend([item("R1")], toRahul, ctx("varun", "internal", "internal")).errors.join(" "), /not ready to deploy/);
for (const type of ["sd_card", "mobile", "power_bank"]) {
  const r = planSend([item("X", { item_type: type })], toRahul, ctx("varun", "internal", "internal"));
  assert.match(r.errors.join(" "), /Only demo rigs can be sent to an RSM/, type);
}

// RSM receive: only the rigs sent to them. They are then With RSM under that RSM.
const sent = item("R1", { status: "pending_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad" });
const recv = planReceiveHeld([sent], { note: "" }, ctx("rsm-rahul", "rsm", "rsm"));
assert.deepEqual(recv.errors, []);
assert.equal(recv.items[0].status, "with_rsm");
assert.equal(recv.items[0].current_holder, "rsm-rahul");
assert.ok(planReceiveHeld([sent], { note: "" }, ctx("rsm-priya", "rsm", "rsm")).errors.length, "another RSM can't receive it");
assert.ok(planReceiveHeld([item("R9")], { note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.length, "an in-stock rig can't be received");
assert.ok(
  planReceiveHeld([item("S1", { item_type: "sd_card", status: "pending_rsm", current_holder: "rsm-rahul" })], { note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.length,
  "an RSM can't receive an SD card",
);

// RSM send: only rigs with them, only back to Varun. It then waits for Varun (Pending receipt at his hub).
const held = item("R1", { status: "with_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad" });
const back = planSend([held], { recipient: "varun", toHub: "hyderabad", fromHub: "", note: "demo over" }, ctx("rsm-rahul", "rsm", "rsm"));
assert.deepEqual(back.errors, []);
assert.equal(back.items[0].status, "pending");
assert.equal(back.items[0].current_holder, "varun");
assert.equal(back.items[0].current_hub, "bangalore", "goes to Varun's hub");
assert.match(planSend([held], { recipient: "im-blr", toHub: "bangalore", fromHub: "", note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.join(" "), /only back to a demo rig manager, to another RSM, or to the QC team/);

// RSM → another RSM: a straight hand-off. It waits for that RSM at their own hub, then is With RSM under them.
const handoff = planSend([held], { recipient: "rsm-priya", toHub: "hyderabad", fromHub: "", note: "" }, ctx("rsm-rahul", "rsm", "rsm"));
assert.deepEqual(handoff.errors, []);
assert.equal(handoff.items[0].status, "pending_rsm");
assert.equal(handoff.items[0].current_holder, "rsm-priya");
assert.equal(handoff.items[0].current_hub, "bangalore", "goes to the other RSM's hub");
assert.equal(handoff.events[0].from_id, "rsm-rahul");
const priyaGot = planReceiveHeld(handoff.items, { note: "", sentBy: new Map([["R1", { id: "rsm-rahul", name: "Rahul S" }]]) }, ctx("rsm-priya", "rsm", "rsm"));
assert.deepEqual(priyaGot.errors, []);
assert.equal(priyaGot.items[0].status, "with_rsm");
assert.equal(priyaGot.events[0].from_id, "rsm-rahul");
assert.match(planSend([held], { recipient: "rsm-rahul", toHub: "hyderabad", fromHub: "", note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.join(" "), /another RSM/, "not to themselves");

// RSM → QC team: only a faulty rig, with a note saying what is wrong. QC receives it at Bangalore.
const noNote = planSend([held], { recipient: "qc-manju", toHub: "hyderabad", fromHub: "", note: " " }, ctx("rsm-rahul", "rsm", "rsm"));
assert.match(noNote.errors.join(" "), /faulty rig/);
const faulty = planSend([held], { recipient: "qc-manju", toHub: "hyderabad", fromHub: "", note: "camera not powering on" }, ctx("rsm-rahul", "rsm", "rsm"));
assert.deepEqual(faulty.errors, []);
assert.equal(faulty.items[0].status, "pending_qc");
assert.equal(faulty.items[0].current_hub, "bangalore");
assert.equal(faulty.events[0].note, "camera not powering on");
const qcGot = planReceiveHeld(faulty.items, { note: "" }, ctx("qc-manju", "qc", "qc"));
assert.deepEqual(qcGot.errors, []);
assert.equal(qcGot.items[0].status, "with_qc");
const notMine = item("R2", { status: "with_rsm", current_holder: "rsm-priya" });
assert.match(planSend([notMine], { recipient: "varun", toHub: "bangalore", fromHub: "", note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.join(" "), /only send rigs that are with you/);
assert.ok(planSend([held], { internalName: "Someone", toHub: "bangalore", fromHub: "", note: "" }, ctx("rsm-rahul", "rsm", "rsm")).errors.length, "no typed names");

// Varun (or an admin / IM at his hub) receives it into stock.
const home = planReceive(back.items, { hub: "bangalore", note: "" }, ctx("varun", "internal", "internal"));
assert.deepEqual(home.errors, []);
assert.equal(home.items[0].status, "in_stock");

// Who may manage demo rigs; dashboard states.
assert.ok(!canManageDemoRigs({ role: "admin", email: "someadmin@ailabs.instawork.com" }, people), "other admins don't see demo rigs");
assert.ok(canManageDemoRigs({ role: "admin", email: "MJoshi@ailabs.instawork.com" }, people));
assert.ok(canManageDemoRigs({ role: "admin", email: "asaikia@ailabs.instawork.com" }, people));
assert.ok(canManageDemoRigs({ role: "internal", email: "vkamath@instawork.com" }, people));
assert.ok(!canManageDemoRigs({ role: "internal", email: "other@example.com", personId: "varun" }, people));
assert.ok(!canManageDemoRigs({ role: "internal", personId: "other-int" }, people));
assert.ok(!canManageDemoRigs({ role: "rsm", personId: "rsm-rahul" }, people));
assert.equal(rigState("pending_rsm", "pass"), "rsm_pending");
assert.equal(rigState("with_rsm", "pass"), "rsm");

// The tick decides, not the name: a ticked person with any name (and any role) manages demo rigs, an unticked
// "Varun Kamath" or an inactive ticked person does not, and there can be more than one manager.
const ticked = [
  person("varun", "Varun Kamath", "internal", "bangalore"), // unticked by an admin
  person("meera", "Meera N", "im", "hyderabad", true), // second manager, an IM
  person("left", "Old Manager", "internal", "bangalore", true, "false"), // ticked but deactivated
  person("anil", "Anil K", "internal", "bangalore", true),
  person("im-blr", "Bangalore IM", "im", "bangalore"),
  person("rsm-rahul", "Rahul S", "rsm", "hyderabad"),
];
assert.ok(!isDemoRigManager(ticked, "varun"), "the name alone no longer counts");
assert.ok(!canManageDemoRigs({ role: "internal", personId: "varun" }, ticked));
assert.ok(isDemoRigManager(ticked, "meera") && isDemoRigManager(ticked, "anil"));
assert.ok(!isDemoRigManager(ticked, "left"), "an inactive person is never a manager");
assert.ok(!isDemoRigManager(ticked, undefined) && !isDemoRigManager(ticked, "nobody"));
assert.deepEqual(demoRigManagers(ticked).map((p) => p.person_id), ["meera", "anil"]);
assert.ok(!canManageDemoRigs({ role: "im", personId: "meera" }, ticked), "a manager tick cannot grant record access");
assert.deepEqual(demoRigManagers(people.map((p) => ({ ...p, demo_rig_manager: "" }))), [], "nobody ticked: admins only");
const tctx = (actor: string, role: Role, qc: Record<string, string> = {}) => ({ ...ctx(actor, role, role, qc), people: ticked });
// Anil (ticked) can send to an RSM; Varun (unticked) can't.
assert.deepEqual(planSend([item("R1")], toRahul, tctx("anil", "internal", { R1: "pass" })).errors, []);
assert.match(planSend([item("R1")], toRahul, tctx("varun", "internal", { R1: "pass" })).errors.join(" "), /Only Admin or a demo rig manager/);
assert.deepEqual(planSend([item("R1")], toRahul, tctx("meera", "im", { R1: "pass" })).errors, [], "a ticked IM can send to an RSM");
// An RSM sends back to any active manager (here an IM at Hyderabad): it waits there for her to receive it.
const toMeera = planSend([held], { recipient: "meera", toHub: "bangalore", fromHub: "", note: "" }, tctx("rsm-rahul", "rsm"));
assert.deepEqual(toMeera.errors, []);
assert.equal(toMeera.items[0].status, "pending");
assert.equal(toMeera.items[0].current_holder, "meera");
assert.equal(toMeera.items[0].current_hub, "hyderabad", "goes to the manager's hub");
assert.match(planSend([held], { recipient: "varun", toHub: "bangalore", fromHub: "", note: "" }, tctx("rsm-rahul", "rsm")).errors.join(" "), /only back to a demo rig manager/);
assert.match(planSend([held], { recipient: "left", toHub: "bangalore", fromHub: "", note: "" }, tctx("rsm-rahul", "rsm")).errors.join(" "), /only back to a demo rig manager|Choose the person/);

// Demo rig rows: days held, state, filters.
const now = Date.parse("2026-12-17T12:00:00+05:30");
const rows = demoRigRows(
  [
    item("R1", { status: "with_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad", last_event_id: "e1" }),
    item("R2", { status: "pending_rsm", current_holder: "rsm-priya", last_event_id: "e2" }),
    item("R3"),
  ],
  new Map([
    ["e1", { occurred_at: "2026-11-12T09:40:00+05:30", from_person: "Varun Kamath" }],
    ["e2", { occurred_at: "2026-12-17T10:15:00+05:30", from_person: "Varun Kamath" }],
  ]),
  people,
  hubs,
  new Map([["R1", "pass"]]),
  now,
);
assert.equal(rows.length, 2);
assert.equal(rows[0].itemId, "R1");
assert.equal(rows[0].days, 35);
assert.equal(rows[0].city, "hyderabad");
assert.equal(rows[1].state, "on_way");
assert.equal(filterDemoRigs(rows, { rsm: "", city: "", state: "long", qc: "", q: "" }).length, 1);
assert.equal(filterDemoRigs(rows, { rsm: "rsm-priya", city: "", state: "", qc: "", q: "" })[0].itemId, "R2");

// An RSM-to-RSM hand-off is marked on the Demo rigs page.
const passed = demoRigRows(
  [item("R4", { status: "pending_rsm", current_holder: "rsm-priya", last_event_id: "e4" })],
  new Map([["e4", { occurred_at: "2026-12-17T10:15:00+05:30", from_person: "Rahul S", from_id: "rsm-rahul" }]]),
  people,
  hubs,
  new Map(),
  now,
);
assert.equal(passed[0].sentBy, "Rahul S (RSM hand-off)");

// A faulty demo rig an RSM sent to QC: marked on QC's receive list and listed on the Demo rigs page with the note.
assert.ok(isRsmFaultSend(faulty.events[0], people), "RSM send to QC is a fault send");
assert.ok(!isRsmFaultSend({ ...faulty.events[0], from_id: "varun" }, people), "not from an RSM");
assert.ok(!isRsmFaultSend(qcGot.events[0], people), "QC's receive is not the send");
const faultyRows = rsmFaultyRows(
  [...faulty.items, item("R5", { status: "pending_qc" }), item("R6", { status: "with_rsm", current_holder: "rsm-rahul" })],
  new Map<string, Record<string, string>>([
    ["R1", faulty.events[0]],
    ["R5", { occurred_at: "2026-12-17T09:00:00+05:30", from_id: "im-blr", status_after: "pending_qc", note: "x" }],
  ]),
  people,
);
assert.equal(faultyRows.length, 1, "only RSM sends, only rigs QC has");
assert.equal(faultyRows[0].itemId, "R1");
assert.equal(faultyRows[0].rsm, "Rahul S");
assert.equal(faultyRows[0].fault, "camera not powering on");
assert.equal(faultyRows[0].state, "on_way");
const received = rsmFaultyRows(qcGot.items, new Map([["R1", faulty.events[0]]]), people);
assert.equal(received[0].state, "with_qc");
assert.equal(received[0].qcPerson, "Manju");

// Demo rigs page filters: every state/QC value the page offers (dropdowns built from the label maps, and the
// summary tiles' links) must be one cleanDemoRigFilters accepts, or picking it would be silently ignored.
assert.deepEqual(Object.keys(DEMO_RIG_STATE_LABELS).sort(), [...DEMO_RIG_STATE_FILTERS].sort(), "a label for every state filter");
assert.deepEqual(Object.keys(DEMO_RIG_QC_LABELS).sort(), [...DEMO_RIG_QC_FILTERS].sort(), "a label for every QC filter");
const noFilters = { rsm: "", city: "", state: "", qc: "", q: "" };
for (const state of Object.keys(DEMO_RIG_STATE_LABELS)) {
  assert.deepEqual(cleanDemoRigFilters({ ...noFilters, state }).ignored, [], `state dropdown value ${state} is accepted`);
}
for (const qc of Object.keys(DEMO_RIG_QC_LABELS)) {
  assert.deepEqual(cleanDemoRigFilters({ ...noFilters, qc }).ignored, [], `QC dropdown value ${qc} is accepted`);
}
const pageSource = readFileSync(new URL("../src/app/demo-rigs/page.tsx", import.meta.url), "utf8");
assert.doesNotMatch(pageSource, /<option\s+value="[^"]+"/, "state/QC dropdown options come from the filter lists, not hard-coded values");
const tileLinks = [...pageSource.matchAll(/["`](state|qc)=([a-z_]+)["`]/g)];
assert.ok(tileLinks.length >= 5, "found the summary tiles' filter links");
for (const [, key, value] of tileLinks) {
  assert.deepEqual(cleanDemoRigFilters({ ...noFilters, [key]: value }).ignored, [], `tile link ${key}=${value} is accepted`);
}

// RSM phone scan (user, 2026-12-21): take is at once, return goes back where it came from.
{
  const sc = (actor: string) => ({ ...ctx(actor, "rsm", "rsm"), rsmHub: people.find((p) => p.person_id === actor)?.hub ?? "" });
  const vr = item("IC-D3", { status: "with_internal", current_holder: "varun", current_hub: "bangalore" });
  const take = planRsmTake(vr, sc("rsm-rahul"));
  assert.deepEqual(take.errors, []);
  assert.equal(take.items[0].status, "with_rsm");
  assert.equal(take.items[0].current_holder, "rsm-rahul");
  assert.equal(take.items[0].current_hub, "hyderabad");
  assert.equal(take.events[0].from_id, "varun");
  const mineNow = take.items[0];
  assert.match(planRsmTake(mineNow, sc("rsm-rahul")).errors[0], /Already with you/);
  assert.match(planRsmTake(mineNow, sc("rsm-priya")).errors[0], /With Rahul S/);
  assert.match(planRsmTake(item("R9", { status: "with_internal", current_holder: "varun" }), sc("rsm-rahul")).errors[0], /Not a demo rig/);
  assert.match(planRsmTake(item("IC-D4", { status: "with_fo", current_holder: "x" }), sc("rsm-rahul")).errors[0], /Not available/);
  assert.match(planRsmTake(item("IC-D4"), sc("rsm-rahul"), "fail").errors[0], /QC failed/);
  // Sent to Rahul by an admin: Rahul's scan receives it; Priya can't.
  const sent = item("IC-D5", { status: "pending_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad" });
  assert.equal(planRsmTake(sent, sc("rsm-rahul")).events[0].action, "receive");
  assert.match(planRsmTake(sent, sc("rsm-priya")).errors[0], /With Rahul S/);
  assert.equal(take.events[0].from_person, "Varun Kamath", "Varun is the default sender");
  // Taken from stock: still recorded as from Varun.
  assert.equal(planRsmTake(item("IC-D6"), sc("rsm-rahul")).events[0].from_id, "varun");
  // Return: always back to Varun.
  const ret = planRsmReturn(mineNow, sc("rsm-rahul"));
  assert.deepEqual(ret.errors, []);
  assert.equal(ret.items[0].status, "with_internal");
  assert.equal(ret.items[0].current_holder, "varun");
  assert.equal(ret.items[0].current_hub, "bangalore");
  assert.match(planRsmReturn(mineNow, sc("rsm-priya")).errors[0], /Not with you/);
  assert.equal(scannedId("https://x.app/inventory/IC-D7"), "IC-D7");
  assert.equal(scannedId(" IC-D7 "), "IC-D7");
}

console.log("RSM demo rig rules: all checks passed");
