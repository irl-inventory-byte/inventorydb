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
let submitted;
const statusLookups = [];
let finishOldLookup;
stub(path + "actions", {
  async setLabelValidity(id, value, previous) {
    const row = rows.find(row => row.id === id);
    if (!row || (row.isValid ?? null) !== previous) return { error: "Review conflict" };
    row.isValid = value;
    return { isValid: value };
  },
  lookupRigStatuses(ids) {
    statusLookups.push(ids);
    if (ids[0] === "123") return new Promise(resolve => { finishOldLookup = resolve; });
    return {
      rigs: ids.filter(ic => ic !== "999").map(ic => ({
        ic, city: "Bangalore", status: ic === "001" ? "In stock" : "Pending receipt",
        badge: ic === "001" ? "QC PASSED" : "RTD RIG",
        colorCycle: ic === "001" ? "qc-im" : "hw-qc"
      })),
      missing: ids.filter(ic => ic === "999").map(ic => `IC-${ic}`),
    };
  },
  lookupRigStickers(ids) {
    return {at: now, stickers: ids.map(ic => ({
      ic, city: "Bangalore", status: ic === "001" ? "In stock" : "Pending receipt",
      badge: ic === "001" ? "QC PASSED" : "RTD RIG",
      colorCycle: ic === "001" ? "qc-im" : "hw-qc"
    }))};
  },
  dispatchLabels(request) {
    submitted = request;
    return {rows: request.ids.map(ic => ({
      ...base, id:`new-${ic}`, ic, cycle:request.cycle,
      name:`${request.checkout.role} - ${request.checkout.name}`,
      city:request.checkout.location, sentBy:"Test QC", recipient:"Asha",
    }))};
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
        {person_id:"qc",name:"Test QC",role:"qc",hub:"blr"},
        {person_id:"fo2",name:"Sample",role:"fo",hub:"ngp"},
        {person_id:"fo1",name:"Amal",role:"fo",hub:"blr"},
        {person_id:"fo3",name:"Inactive",role:"fo",hub:"blr",active:"false"},
        {person_id:"ifo1",name:"Other",role:"ifo",hub:"pune"},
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
  assert(!$(".qh-print-only"));
  assert(!$(".qh-validity"));
  assert.equal($(".qh-review-value").textContent, "Not reviewed");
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
  const validity = () => [...document.querySelectorAll(".qh-validity")];
  const selected = (index) => validity()[index].querySelector('[aria-pressed=true]')?.textContent;
  assert.equal(selected(0), undefined);
  await click(validity()[0].querySelector('[data-value=true]'));
  assert.equal(selected(0), "Valid");
  assert.equal(selected(3), undefined); // Earlier handoff, same IC.
  await click(validity()[0].querySelector('[data-value=false]'));
  assert.equal(selected(0), "Invalid");
  assert.equal(rows[0].isValid, false);
  assert.equal(rows[3].isValid, undefined);
  viewOnly = true;
  await render();
  assert.equal($(".qh-review-value").textContent, "Invalid");
  assert(!$(".qh-validity"));
  viewOnly = false;
  await render();
  assert.equal(selected(0), "Invalid");
  assert($("#qh-form"));
  assert($('a[href="/handover/receive"]'));
  assert($("#receipt-tracker"));
  // Capture the PDF sent to the viewer instead of opening an OS print dialog.
  const printJobs = [];
  const { PDFDocument } = require("pdf-lib");
  const objects = new Map();
  const urls = URL.createObjectURL;
  URL.createObjectURL = blob => {
    const url = urls(blob);
    objects.set(url, blob);
    return url;
  };
  const append = document.body.append.bind(document.body);
  document.body.append = (frame) => {
    append(frame);
    if (frame.tagName !== "IFRAME") return;
    frame.contentWindow.focus = () => {};
    frame.contentWindow.print = () => printJobs.push(objects.get(frame.src));
    queueMicrotask(() => frame.dispatchEvent(new Event("load")));
  };
  async function checkFeed(selector, paper) {
    const count = printJobs.length;
    await act(async () => {
      $(selector).click();
      for (let i = 0; i < 100 && printJobs.length === count; i++)
        await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(printJobs.length, count + 1);
    const job = printJobs.at(-1);
    assert.equal(job.type, "application/pdf");
    const pdf = await PDFDocument.load(await job.arrayBuffer());
    assert.equal(pdf.getPageCount(), 1);
    const page = pdf.getPage(0);
    assert.equal(page.node.Contents(), undefined);
    assert.deepEqual([page.getWidth(), page.getHeight()].map(pt => Math.round(pt * 25.4 / 72)), paper);
    assert.equal(submitted, undefined);
  }
  await checkFeed(".qh-print-tools .qh-feed", [50,25]);
  async function change(selector, value) {
    await act(async () => {
      const field = $(selector);
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  const names = () => Array.from($("#qh-name").options, (o) => o.value);
  const rotation = ".qh-three label:first-child select";
  await click($(".qh-paper-mode button:last-child"));
  await change(rotation, "90");
  await checkFeed(".qh-print-tools .qh-feed", [25,50]);
  await change(rotation, "0");
  await change(".qh-three label:nth-child(2) select", "continuous");
  await checkFeed(".qh-print-tools .qh-feed", [50,28]);
  await change(".qh-three label:nth-child(2) select", "gap");
  await click($(".qh-paper-mode button:first-child"));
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
  await click($(".qh-cycle.qc-im input"));
  assert(!$("#qh-city"));
  assert($("#qh-officer").required && $("#qh-location").required);
  const officers = () => Array.from($("#qh-officer").options, o => o.textContent);
  assert.deepEqual(officers(), ["Select FO name","Amal · Bangalore","Sample · Nagpur"]);
  assert($("#qh-locations option[value=Nagpur]"));
  const type = (id, text) => act(async () => {
    const input = $(id);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const settle = () => act(async () => { await new Promise(r => setTimeout(r, 355)); });
  await type("#qh-ic","1");
  await type("#qh-ic","123");
  await settle();
  assert.deepEqual(statusLookups, [["123"]]);
  await type("#qh-ic","IC-151");
  await settle();
  assert.match($(".qh-current").textContent,/IC-151Pending receiptRTD RIGBangalore/);
  await act(async () => finishOldLookup({error:"Outdated result"}));
  assert.doesNotMatch($(".qh-current").textContent,/Outdated/);
  assert.equal(submitted,undefined);
  await click($(".qh-print-only"));
  assert.match($(".qh-sheet").textContent,/IC-151Pending receiptBangaloreRTD RIG/);
  assert.equal(submitted,undefined);
  await click($("dialog header button"));
  await change("#qh-name","qc");
  await change("#receiver","a");
  await type("#qh-ic","001");
  assert.doesNotMatch($(".qh-current").textContent,/IC-151/);
  await settle();
  assert.match($(".qh-current").textContent,/IC-001In stockQC PASSED/);
  await click($('button[form="qh-form"]'));
  assert($("#qh-officer-error") && $("#qh-location-error"));
  await change("#qh-officer","fo2");
  await type("#qh-location","Nagpur");
  assert.match($(".qh-stage").textContent,/FO - SampleNagpurQC CHECKOUT/);
  await click($('.qh-checkout button:last-child'));
  assert.equal($("#qh-officer").value,"");
  assert.deepEqual(officers(), ["Select IFO name","Other · Pune"]);
  await change("#qh-officer","ifo1");
  await type("#qh-location","Custom site");
  assert.match($(".qh-stage").textContent,/IFO - OtherCustom siteQC CHECKOUT/);
  assert.equal(submitted, undefined);
  await click($('[aria-label="Entry mode"] button:last-child'));
  await type("#qh-ic", "001\n999");
  await settle();
  assert.match($(".qh-current").textContent,/IC-999Rig not found/);
  assert.match($(".qh-current").textContent,/IC-001In stockQC PASSED/);
  await type("#qh-ic", "");
  assert(!$(".qh-current"));
  await type("#qh-ic", "001\n002");
  await click($(".qh-print-only"));
  assert.equal(submitted,undefined);
  assert.match($(".qh-sheet").textContent,/IFO - OtherCustom siteQC PASSED/);
  assert.match($(".qh-sheet").textContent,/IFO - OtherCustom siteRTD RIG/);
  const prepared = $(".qh-sheet").textContent;
  await checkFeed("dialog .qh-feed", [50,25]);
  assert.match($(".qh-printer-guide").textContent, /Printer paper: 50 × 25 mm/);
  assert.match($(".qh-print-footer").textContent, /Download PDF/);
  assert.equal($(".qh-sheet").textContent, prepared);
  assert.equal($("dialog .qh-primary").textContent.trim(), "Print 2 labels");
  await click($("dialog header button"));
  win.confirm = () => true;
  await click($('button[form="qh-form"]'));
  assert.deepEqual(submitted.ids, ["001", "002"]);
  assert.deepEqual(submitted.checkout, {role:"IFO",personId:"ifo1",name:"Other",location:"Custom site"});
  assert.equal(submitted.sender,"qc");
  assert.equal(submitted.recipient,"a");
  assert.equal(document.querySelectorAll(".qh-sheet .qh-sticker").length, 2);
  for (const sticker of document.querySelectorAll(".qh-sheet .qh-sticker"))
    assert.match(sticker.textContent,/IFO - OtherCustom siteQC CHECKOUT/);
  await click($("dialog header button"));
  assert.match($(".rt-wrap .list").textContent,/Test QC → Asha/);
  await click($(".c-act .qh-reprint"));
  assert.match($(".qh-sheet").textContent,/IFO - OtherCustom siteQC CHECKOUT/);
  await click($("dialog header button"));
  await click($(".qh-cycle.qc-hw input"));
  assert(!$("#qh-officer") && !$("#qh-location"));
  await click($(".qh-cycle.qc-im input"));
  assert.equal($("#qh-officer").value,"");
  assert.equal($("#qh-location").value,"");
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
