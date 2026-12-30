// node --import tsx scripts/test-ticket-recipient.cjs — no inventory or email writes.
const assert = require("node:assert/strict");
const { window } = new (require("jsdom").JSDOM)("<main></main>");
const { document } = window;
Object.assign(globalThis, { window, document, FormData: window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
require.extensions[".css"] = (m) => (m.exports = {});
const sent = [];
const hold = Promise.withResolvers();
require.cache[require.resolve("../src/app/handover/actions")] = {
  exports: {
    sendCards: async (data) => {
      sent.push(Object.fromEntries(data));
      await hold.promise;
    },
  },
};
const { act, createElement: h } = require("react");
const { createRoot } = require("react-dom/client");
const Form = require("../src/app/handover/send/SendForm").default;
const { TicketRecipient, TicketIssueFields } = require("../src/app/handover/send/TicketForm");
const { recipientVersion } = require("../src/app/handover/send/recipient");
const original = {
  id: "f",
  name: "Officer One",
  email: "one@example.test",
  phone: "222",
  role: "fo",
  hub: "a",
};
const next = { id: "i", name: "Courier Two", email: "two@example.test", phone: "333", role: "ifo", hub: "b" };
const ticket = {
  version: "v1",
  bookedId: "f",
  bookedName: original.name,
  editable: true,
  rigs: ["IC-101"],
  options: [original, next, { ...original, id: "no", email: "" }],
};
(async () => {
  const root = createRoot(document.querySelector("main"));
  await act(async () =>
    root.render(
      h(
        Form,
        { desk: false, ticket },
        h(TicketRecipient),
        h(
          "select",
          { name: "hub", defaultValue: "a" },
          h("option", { value: "a" }, "Home"),
          h("option", { value: "b" }, "Other"),
        ),
        h(TicketIssueFields),
        h("textarea", { name: "scanned", defaultValue: "IC-101" }),
        h("button", { type: "submit" }, "Review recipient"),
      ),
    ),
  );
  const get = (selector) => document.querySelector(selector);
  const click = async (selector) => act(async () => get(selector).click());
  const review = () => click("button[type=submit]");
  assert.match(get("summary").textContent, /Officer One — one@example.test/);
  await review();
  assert(!get("dialog").open);
  assert(!get("form").checkValidity());
  await click('[name=maskAndHeadcap][value=yes]');
  assert(get("form").checkValidity());
  await review();
  assert(get("dialog").open);
  assert(get("dialog button").disabled);
  await click("dialog button:last-child");
  assert.equal(sent.length, 0);
  await click("summary");
  await click("details button:last-child");
  assert(!get("[name=maskAndHeadcap]:checked"));
  await click('[name=maskAndHeadcap][value=no]');
  await review();
  assert(!get("dialog").open);
  assert.match(get("form").textContent, /valid name and email/);
  const search = get("[type=search]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(search, "333");
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(document.querySelectorAll("details button").length, 1);
  await click("details button");
  assert(!get("[name=maskAndHeadcap]"));
  await review();
  assert.match(get("dialog").textContent, /Officer One → Courier Two/);
  assert.match(get("dialog").textContent, /two@example.test/);
  assert.match(get("dialog").textContent, /LocationOther/);
  await click("dialog button:last-child");
  assert.equal(sent.length, 0);
  assert.equal(get("textarea").value, "IC-101");
  assert.equal(get("[name=recipient]").value, "i");
  await review();
  assert(get("dialog button").disabled);
  await click("dialog input[type=checkbox]");
  act(() => {
    get("dialog button").click();
    get("dialog button").click();
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipientRole, "ifo");
  assert(!("maskAndHeadcap" in sent[0]));
  assert.equal(sent[0].confirmedRecipient, recipientVersion(next, "b"));
  assert.equal(sent[0].ticketReview, "v1");
  await act(async () => hold.resolve());
  act(() => root.unmount());
  window.close();
  console.log(
    "Recipient picker, missing details, review, back, retained scans, confirmation and double-click passed",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
