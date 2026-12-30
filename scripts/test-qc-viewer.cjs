// Render the QC page with synthetic access and handoff data, without a login or stock writes.
// node --import tsx scripts/test-qc-viewer.cjs
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const win = new JSDOM('<div id="root"></div>', {
  url: "https://example.invalid/qc/labels",
  pretendToBeVisual: true,
}).window;
for (const key of [
  "window",
  "document",
  "HTMLElement",
  "HTMLInputElement",
  "Node",
  "Event",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "DocumentFragment",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])
  global[key] = win[key];
win.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
win.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
require.extensions[".css"] = () => {};
const React = (global.React = require("react"));
const { act } = React;
const { createRoot } = require("react-dom/client");
global.IS_REACT_ACT_ENVIRONMENT = true;
const path = "../src/app/qc/labels/";
const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { exports };
};
let refreshCount = 0;
const router = {
  refresh() {
    refreshCount++;
  },
};
stub("next/navigation", { useRouter: () => router });
stub("next/link", {
  default: ({ href, children }) => React.createElement("a", { href }, children),
  __esModule: true,
});
let viewOnly = true;
stub("../src/lib/authz", {
  requireRole: async () => ({ role: "admin", viewOnly }),
});
stub(path + "actions", {
  dispatchLabels() {
    throw Error("Unexpected dispatch");
  },
});
const now = Date.now();
const base = {
  id: "a",
  ic: "042",
  cycle: "im-qc",
  city: "Bangalore",
  copies: 3,
  name: "Priya",
  recipient: "Anil",
  at: now - 10000000,
  remark: "",
  receipt: "pending",
};
const rows = [
  base,
  {
    ...base,
    id: "b",
    ic: "107",
    cycle: "qc-hw",
    receipt: "review",
    at: now - 11000000,
  },
  {
    ...base,
    id: "c",
    ic: "081",
    cycle: "hw-qc",
    at: now - 900000,
    receipt: "pending",
  },
  {
    ...base,
    id: "d",
    ic: "042",
    cycle: "qc-im",
    at: now - 20000000,
    receipt: "received",
    receivedBy: "Ravi",
    receivedAt: new Date(now - 19800000).toISOString(),
  },
];
stub("../src/lib/store", {
  getSwitching: () => ({
    pool: { query: async () => ({ rows: rows.slice() }) },
  }),
  getStore: () => ({
    list: async (tab) => {
      assert(!viewOnly, "Do not load staff for viewers");
      if (tab === "hubs") return [
        {hub_id:"blr", name:"Bangalore", city:"Bangalore"},
        {hub_id:"lab", name:"Lab", city:"Bengaluru"},
        {hub_id:"ngp", name:"Nagpur", city:"Nagpur"},
        {hub_id:"pune", name:"Pune", city:"Pune"},
      ];
      return [
        {person_id:"a",name:"Asha",role:"im",hub:"blr"},
        {person_id:"b",name:"Bina",role:"im",hub:"lab"},
        {person_id:"c",name:"Chitra",role:"im",hub:"ngp"},
        {person_id:"d",name:"Deepa",role:"im",hub:"ngp",active:"false"},
      ];
    },
  }),
});
const Page = require(path + "page").default;
const root = createRoot(document.querySelector("#root"));
const $ = (q) => document.querySelector(q);
const click = async (node) => {
  await act(async () => node.click());
};
async function render() {
  const page = await Page();
  await act(async () => root.render(page));
}
async function main() {
  await render();
  assert($("#receipt-tracker"));
  assert(!$("#qh-form"));
  assert(!$('a[href="/handover/receive"]'));
  assert(!$('button[type="submit"]'));
  const counts = () =>
    Array.from(
      document.querySelectorAll(".metrics strong"),
      (e) => e.textContent,
    );
  assert.deepEqual(counts(), ["4", "2", "1", "1", "1"]);
  const first = $(".rt-wrap .line button");
  assert.equal(first.textContent, "IC-042");
  await click(first);
  const dialog = $("dialog");
  assert(dialog.open);
  assert.match(dialog.textContent, /Received by Ravi/);
  assert.match(dialog.textContent, /3m 20s/);
  assert.match(dialog.textContent, /Awaiting receipt/);
  assert(!dialog.querySelector(".act"));
  await click(dialog.querySelector("button"));
  await click($(".metrics button:nth-child(3)"));
  assert.equal(document.querySelectorAll(".rt-wrap .line button").length, 1);
  await click($(".rt-wrap header button"));
  assert.equal(refreshCount, 1);
  rows[0] = {
    ...base,
    receipt: "received",
    receivedBy: "Neha",
    receivedAt: new Date(now - 60000).toISOString(),
  };
  await render();
  assert.deepEqual(counts(), ["4", "1", "0", "2", "1"]);
  assert($(".rt-wrap .empty"));
  await click($(".metrics button:nth-child(4)"));
  assert.match($(".rt-wrap .list").textContent, /Neha/);
  // A viewer who returns to an old tab should get fresh results without
  // losing the selected filter. Hidden tabs must not reload on that event.
  const originalNow = Date.now;
  let hidden = true;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  const visibility = () =>
    act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  Date.now = () => now + 120000;
  await visibility();
  assert.equal(refreshCount, 1);
  hidden = false;
  await visibility();
  assert.equal(refreshCount, 2);
  assert.equal($(".metrics button[aria-pressed=true] span").textContent, "Received");
  Date.now = originalNow;
  viewOnly = false;
  await render();
  assert($("#qh-form"));
  assert($('a[href="/handover/receive"]'));
  assert($("#receipt-tracker"));
  async function change(selector, value) {
    await act(async () => {
      const field = $(selector);
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const names = () => Array.from($("#qh-name").options, (o) => o.value);
  await change("#qh-name","a");
  assert.equal($("#qh-city").value,"blr");
  await change("#qh-city","ngp");
  assert.deepEqual(names(),["","c"]);
  assert.equal($("#qh-name").value,"c");
  assert.match($(".qh-stage").textContent,/Chitra/);
  await change("#qh-city","lab");
  assert.deepEqual(names(),["","a","b"]);
  assert.equal($("#qh-name").value,"");
  await change("#qh-name","a");
  assert.equal($("#qh-city").value,"lab");
  await change("#qh-city","pune");
  assert.equal($("#qh-name").value,"");
  assert($("#qh-name").disabled && $('button[form="qh-form"]').disabled);
  assert.match($("#qh-form").textContent,/No active IM assigned to Pune/);
  assert.doesNotMatch($(".qh-stage").textContent,/Asha/);
  console.log(
    "Viewer layout, history, filtered counts, refresh, and operator controls passed",
  );
}
main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    act(() => root.unmount());
    win.close();
  });
