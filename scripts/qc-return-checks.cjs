// Used by test-qc-send against memory and a disposable PostgreSQL database only.
const assert = require("node:assert/strict");
module.exports = async function checkReturn(store, now, saveTicket, setRole) {
  const { returnVersion, currentTicket } = require("../src/lib/qc-cycle");
  const ids = ["IC-701", "IC-702"];
  const issued = {
    booking_id: "return",
    exit_at: "",
    rigs: "2",
    rig_ids: ids.join(";"),
    hub: "blr",
    fo_id: "fo",
    fo_name: "Officer",
    issue_batch: "original",
    issued_at: now,
    hand_at: now,
    reported_at: now,
    report_at: now,
    confirmed_at: now,
    prep_at: now,
    ready_at: now,
    confirmed_by: "IM",
    issued_by: "IM",
    updated_at: now,
  };
  const checkout = ids.map((item_id) => ({
    item_id,
    event_id: `out-${item_id}`,
    batch_id: "original",
    action: "check_out",
    occurred_at: now,
    recorded_at: now,
    to_id: "fo",
    hub: "blr",
    status_after: "with_fo",
  }));
  const rigs = checkout.map((e) => ({
    item_id: e.item_id,
    last_event_id: e.event_id,
    item_type: "rig",
    current_holder: "fo",
    current_hub: "blr",
    status: "with_fo",
  }));
  const ticket = async () => (await store.list("qc_tracker")).find((t) => t.booking_id === "return");
  const history = () => store.events({ itemIds: ids });
  const { latestQcMap } = require("../src/lib/rig-state");
  const { planSend } = require("../src/lib/handover");
  const checks = async () => (await store.list("qc_checks")).filter((c) => ids.includes(c.item_id));
  const pass = (at, stage) =>
    store.appendRows(
      "qc_checks",
      ids.map((item_id) => ({
        item_id,
        check_id: `${stage}-${item_id}`,
        qc_status: "pass",
        recorded_at: at,
      })),
    );
  const kit = ["sd_card", "mobile", "power_bank"].map((item_type) => ({
    ...rigs[0], item_type, item_id: `kit-${item_type}`, last_event_id: `out-${item_type}`,
  }));
  const kitEvents = kit.map(i => ({ ...checkout[0], item_id: i.item_id, event_id: i.last_event_id }));
  await store.upsert("items", [...rigs, ...kit]);
  await pass(now, "before");
  assert.equal((await checks()).length, 2);
  await store.appendRows("events", [...checkout, ...kitEvents]);
  await store.upsert("qc_tracker", [issued]);
  const fd = new FormData();
  fd.set("id", "return");
  fd.set("reason", "Replace damaged rig");
  fd.set("returnVersion", returnVersion(issued));
  ids.forEach(id => fd.append("returnRig", id));
  const pull = () => saveTicket("pullBack", fd);
  assert.match((await pull()).message, /Confirm physical return/);
  fd.set("physicalReturn", "yes");
  fd.set("returnVersion", "old");
  assert((await pull()).failed);
  fd.set("returnVersion", returnVersion(issued));
  await store.upsert("items", [{ ...rigs[1], current_holder: "other" }]);
  assert.match((await pull()).message, /IC-702/);
  await store.upsert("items", rigs);
  // The same FO has both tickets; the holder alone must not authorize a return.
  const prior = { ...issued, booking_id: "prior", issue_batch: "prior-batch" };
  await store.upsert("qc_tracker", [prior]);
  fd.set("id", "prior");
  fd.set("returnVersion", returnVersion(prior));
  assert.match((await pull()).message, /No longer with this checkout/);
  assert.equal((await history()).length, 2);
  fd.set("id", "return");
  fd.set("returnVersion", returnVersion(issued));
  // Simulate custody changing after validation, then clear out winning before commit.
  const commit = store.commitQcReturn.bind(store);
  for (const race of [
    () => store.upsert("items", [{ ...rigs[1], last_event_id: "newer" }]),
    () => store.upsert("qc_tracker", [{ ...issued, exit_at: now }]),
  ]) {
    store.commitQcReturn = async (...args) => {
      await race();
      return commit(...args);
    };
    const result = await pull();
    assert(result.failed);
    assert.match(result.message, /Could not confirm/);
    assert.equal((await history()).length, 2);
    assert.equal((await checks()).length, 2);
    assert.equal((await store.getItem(ids[0])).current_holder, "fo");
    assert.equal((await ticket()).issue_batch, "original");
    await store.upsert("items", rigs);
    await store.upsert("qc_tracker", [issued]);
  }
  store.commitQcReturn = commit;
  const attempts = await Promise.all([pull(), pull()]);
  assert.equal(attempts.filter((r) => !r.failed).length, 1, JSON.stringify(attempts));
  assert.equal(attempts.find(r=>!r.failed).reassignId, issued.booking_id);
  assert(!attempts.find(r=>r.failed).reassignId);
  const reopened = await ticket();
  assert.equal(reopened.reported_at, now);
  assert(reopened.returned_at);
  assert(!currentTicket(reopened).cancel_at); // original reporting day ended at midnight
  for (const field of [
    "ready_at",
    "prep_at",
    "rig_ids",
    "hand_at",
    "issued_at",
    "issue_batch",
    "confirmed_at",
    "confirmed_by",
  ])
    assert(!reopened[field]);
  assert.match(reopened.edit_reason, /Replace damaged rig/);
  const { heldAccessories } = require("../src/lib/qc-return");
  const warning = async () => {
    const held = await heldAccessories(store, [{ ...reopened, edit_reason: "New allocation" },
      { ...reopened, booking_id: "another-visit" }], await checks());
    assert(!held.has("another-visit"));
    return require("react-dom/server").renderToStaticMarkup(require("react").createElement(
      require("../src/app/qc-tracker/HeldAccessories").default,
      { name: reopened.fo_name, items: held.get(reopened.booking_id) },
    ));
  };
  const mixed = await warning();
  assert.match(mixed, /Still with Officer/);
  assert.match(mixed, /SD card kit-sd_card/);
  assert.match(mixed, /Mobile kit-mobile/);
  assert.match(mixed, /Power bank kit-power_bank/);
  assert.doesNotMatch(mixed, /IC-70|<input/);
  assert.equal((await store.events({ itemIds: kit.map(i => i.item_id) })).length, 3);
  const receive = kit.map(i => ({ ...i, status: "in_stock", current_holder: "", last_event_id: `in-${i.item_id}` }));
  const receipts = receive.map(i => ({ ...checkout[0], item_id: i.item_id, event_id: i.last_event_id,
    action: "receive", batch_id: "kit-return", status_after: i.status, from_id: "fo", to_id: "im" }));
  await store.commitBatch(receipts.slice(0, 2), receive.slice(0, 2));
  await store.commitBatch([{ ...kitEvents[1], event_id: "out-again", batch_id: "different" }],
    [{ ...kit[1], last_event_id: "out-again" }]);
  const partial = await warning();
  assert.match(partial, /kit-power_bank/);
  assert.doesNotMatch(partial, /kit-sd_card|kit-mobile/);
  await store.commitBatch(receipts.slice(2), receive.slice(2));
  assert.equal(await warning(), "");
  const events = await history();
  assert.equal(events.length, 4);
  for (const id of ids) {
    const rows = events.filter((e) => e.item_id === id);
    assert.deepEqual(
      rows.map((e) => e.action),
      ["check_out", "receive"],
    );
    const rig = await store.getItem(id);
    assert.equal(rig.current_holder, "qc");
    assert.equal(rig.status, "with_qc");
    assert.equal(rig.last_event_id, rows[1].event_id);
    assert.equal(rows[1].from_id, "fo");
    assert.match(rows[1].note, /original/);
  }
  const after = await checks();
  assert.equal(after.length, 4);
  for (const id of ids) {
    const reset = after.find((c) => c.item_id === id && c.qc_status === "qc_pending");
    assert.equal(reset.recorded_at, reopened.returned_at);
    assert.match(reset.comment, /return, checkout original/);
    assert.equal(latestQcMap(after).get(id), "qc_pending");
  }
  const prepare = new FormData();
  prepare.set("id", "return");
  assert(!(await saveTicket("startPrep", prepare)).failed);
  ids.forEach((id) => prepare.append("rig", id));
  const sendToIm = async () =>
    planSend(
      await Promise.all(ids.map((id) => store.getItem(id))),
      { recipient: "im", fromHub: "blr", toHub: "blr", note: "" },
      {
        senderRole: "qc",
        actorPersonId: "qc",
        people: await store.list("people"),
        hubs: await store.list("hubs"),
        qcStatus: latestQcMap(await checks()),
        now,
        by: "qc",
        newId: require("../src/lib/new-id").newId,
      },
    );
  assert.match((await saveTicket("prepareBooking", prepare)).message, /not QC passed/);
  assert.match((await sendToIm()).errors.join(" "), /Record Pass first/);
  await pass(new Date(Date.parse(reopened.returned_at) + 1000).toISOString(), "fresh");
  assert.deepEqual((await sendToIm()).errors, []);
  assert(!(await saveTicket("prepareBooking", prepare)).failed);
  // Reuse one rig at the same mocked time: neither the time nor the item
  // identifies a cycle. A subsequent reissue replaces all live ticket details.
  const second = { ...issued, rigs: "1", rig_ids: ids[0], issue_batch: "second" };
  await store.upsert("qc_tracker", [{ ...second, issued_at: "", issue_batch: "" }]);
  await store.commitBatch(
    [{ ...checkout[0], event_id: "second-out", batch_id: "second" }],
    [{ ...rigs[0], last_event_id: "second-out", updated_at: now, sub_team: "" }],
    second,
  );
  const { returnIssuedRigs } = require("../src/lib/qc-return");
  assert.equal(await returnIssuedRigs(store, second,
    { id: "qc2", name: "Second receiver", email: "second@example.test" },
    "Check: strap\nand buckle"), undefined);
  await store.upsert("qc_tracker", [{ ...issued, issue_batch: "third", edit_reason: "Later edit" }]);
  const { GET } = require("../src/app/api/qc-tracker/returns/route");
  const read = async id => (await GET(new Request(`https://example.test/api/qc-tracker/returns?ticket=${id}`))).json();
  assert.deepEqual(await read("ret"), []);
  const [recent, first, ...extra] = await read("return");
  assert.equal(extra.length, 0);
  assert.notEqual(recent.batch, first.batch);
  assert.deepEqual(first, {
    batch: events.find(e => e.action === "receive").batch_id,
    checkout: "original", receiver: events.find(e => e.action === "receive").to_person,
    returnedAt: reopened.returned_at, reason: "Replace damaged rig", rigs: ids,
  });
  assert.equal(recent.checkout, "second");
  assert.equal(recent.receiver, "Second receiver");
  assert.equal(recent.reason, "Check: strap\nand buckle");
  assert.deepEqual(recent.rigs, [ids[0]]);
  const third = {...second, issue_batch: "third"};
  await store.upsert("qc_tracker", [{ ...third, issued_at: "", issue_batch: "" }]);
  await store.commitBatch([{...checkout[0],event_id:"third-out",batch_id:"third"}],
    [{...rigs[0],last_event_id:"third-out",updated_at:now,sub_team:""}],third);
  fd.set("returnRig",ids[0]);
  fd.set("from","im");
  fd.set("returnVersion",returnVersion(third));
  assert((await pull()).failed, "QC must not route to IM stock");
  setRole("im");
  const page = require("../src/app/handover/receive/page").default;
  const render = async (checkout,rig) => require("react-dom/server").renderToStaticMarkup(await page({searchParams: Promise.resolve({pullBack:"return",checkout,rig})}));
  assert.match(await render("original"), /not available/);
  const form = await render("third");
  for (const text of ["IC-701", "Officer", "Bangalore", "Receive selected rigs"]) assert(form.includes(text));
  fd.delete("physicalReturn");
  assert.match((await pull()).message,/Confirm physical return/);
  assert.equal((await store.getItem(ids[0])).current_holder,"fo");
  fd.set("physicalReturn","yes");
  assert.match((await pull()).message,/received into hub stock/);
  const received = await store.getItem(ids[0]);
  assert.equal(received.status,"in_stock");
  assert.equal(received.current_holder,"");
  assert.equal(received.current_hub,"blr");
  assert.equal((await ticket()).issue_batch, "");
  assert.equal((await read("return")).find(c=>c.checkout==="third").team,"IM");
  assert((await pull()).failed);
  assert.match(await render("third"), /not available/);
  // One checkout, two separate physical returns to different teams.
  await store.upsert("qc_tracker", [{ ...issued, issued_at: "", issue_batch: "" }]);
  await store.commitBatch(checkout.map(e=>({...e,event_id:`split-${e.item_id}`,batch_id:"split"})),
    rigs.map(i=>({...i,last_event_id:`split-${i.item_id}`,updated_at:now,sub_team:""})),
    {...issued,issue_batch:"split"});
  const chosen = await render("split",ids[1]);
  assert.match(chosen, /name="returnRig" checked="" value="IC-702"/);
  assert.doesNotMatch(chosen, /checked="" value="IC-701"/);
  assert.match(await render("split","IC-999"), /not available/);
  fd.set("returnVersion",returnVersion(await ticket()));
  fd.delete("returnRig");
  assert((await pull()).failed);
  fd.append("returnRig", "IC-999");
  assert((await pull()).failed);
  fd.set("returnRig",ids[0]);
  const partialReturn=await pull();
  assert.match(partialReturn.message,/Still with Officer: IC-702/);
  assert(!partialReturn.reassignId);
  const part = await ticket();
  assert.equal(part.rig_ids,ids[1]);
  assert.equal(part.issue_batch,"split");
  assert.equal(part.confirmed_at,issued.confirmed_at);
  assert.equal((await store.getItem(ids[0])).status,"in_stock");
  assert.equal((await store.getItem(ids[1])).current_holder,"fo");
  const remainingForm = await render("split");
  assert.match(remainingForm,/IC-702/);
  assert.doesNotMatch(remainingForm,/IC-701/);
  fd.set("returnRig",ids[1]);
  assert((await pull()).failed, "stale selection must not return another rig");
  fd.set("returnVersion",returnVersion(part));
  setRole("qc"); fd.delete("from");
  const finalReturn=await pull();
  assert.match(finalReturn.message,/Preparation reopened/);
  assert.equal(finalReturn.reassignId,issued.booking_id);
  assert.equal((await store.getItem(ids[1])).status,"with_qc");
  assert.equal((await ticket()).issue_batch,"");
  assert.equal((await ticket()).rigs,"2");
  assert.deepEqual(require('../src/lib/qc-swaps').returnedSlots(await ticket()).map(s=>[s.id,s.team]),
    [[ids[0],"IM"],[ids[1],"QC"]]);
  assert.equal((await read("return")).filter(c=>c.checkout==="split").length,2);
  console.log("One-by-one rig returns to IM and QC passed");
  console.log("IM Receive screen, confirmation, role checks, stock and duplicate guard passed");
  console.log("QC history keeps two return batches separate after reissue and edits");
  console.log("QC reinspection blocks allocation and IM send until a fresh pass");
  console.log(
    "QC return: confirmation, custody and clear-out races, rollback, duplicates and reopening passed",
  );
};
