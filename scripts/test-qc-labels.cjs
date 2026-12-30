// node --import tsx scripts/test-qc-labels.cjs — no external sends, printer or DB needed
const assert = require("node:assert/strict");
const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { exports };
};
const app = "../src/app/qc/labels/";
const { printLayout, artworkBox, pageStyles } = require(app + "print");
const { valid, routes } = require(app + "model");
const user = { email: "test@example.invalid", role: "im", personId: "im" };
const people = ["qc", "im", "hardware"].map((role) => ({
  person_id: role,
  role,
  name: role,
  hub: "blr",
}));
const data = {
  people,
  hubs: [
    { name: "Bangalore", hub_id: "blr" },
    { name: "Nagpur", hub_id: "ngp" },
  ],
  qc_checks: [],
  qc_tracker: [],
};
const item = {
  item_id: "IC-001",
  item_type: "rig",
  current_hub: "blr",
  current_holder: "",
  status: "in_stock",
  last_event_id: "",
};
const batches = [];
const store = {
  list: async (k) => data[k],
  getItemsByIds: async () => new Map([[item.item_id, item]]),
  commitLabelBatch: async (...args) => batches.push(args),
};
stub("../src/lib/authz", { requireRole: async () => user });
stub("../src/lib/store", { getStore: () => store });
stub("../src/lib/receipt-archive", {});
stub("../src/app/handover/actions", { siteUrl: async () => "" });
stub("next/server", { after: () => {} });
const { dispatchLabels } = require(app + "actions");
const req = {
  cycle: "im-qc",
  sender: "im",
  recipient: "qc",
  ids: ["001"],
  copies: 2,
  hub: "blr",
  remark: "Test",
};
(async () => {
  for (const [w, h] of [
    [50, 25],
    [50, 30],
    [40, 20],
    [75, 50],
    [25, 50],
    [20, 20],
  ]) {
    for (const left of [-5, 0, 5]) {
      const box = artworkBox({ w, h, left });
      assert.equal(box.x + box.w / 2, left);
      assert.equal(box.y + box.h / 2, 0);
      assert(box.w > 0 && box.h > 0);
      assert(box.x >= -w / 2 + 1.5 && box.x + box.w <= w / 2 - 1.5);
      assert(box.y >= -h / 2 + 1.5 && box.y + box.h <= h / 2 - 1.5);
    }
    for (const feed of ["0", "90", "180", "270"]) {
      const layout = printLayout({ w, h, gap: 3, feed });
      assert.equal(layout.height, feed === "90" || feed === "270" ? w : h);
      assert.equal(layout.pitch - layout.height, 3);
      const css = pageStyles(layout);
      assert(
        css.includes(`size:${layout.width}mm ${layout.pitch}mm; margin:0`),
      );
      assert(css.includes(`height:${layout.height}mm`));
      assert(css.includes("section+section{break-before:page}"));
    }
  }
  assert.deepEqual(printLayout({ w: 50, h: 25, gap: 3, feed: "0" }), {
    width: 50,
    height: 25,
    pitch: 28,
  });
  assert.deepEqual(printLayout({ w: 50, h: 25, gap: 3, feed: "90" }), {
    width: 25,
    height: 50,
    pitch: 53,
  });
  for (const patch of [
    { cycle: "qc-hw", remark: "" },
    { cycle: "constructor" },
    { copies: 0 },
    { ids: ["001", "001"] },
    { ids: ["D01"] },
    { ids: Array.from({ length: 301 }, (_, i) => String(i)) },
  ])
    assert(!valid({ ...req, ...patch }));
  for (const patch of [
    { sender: "qc" },
    { recipient: "hardware" },
    { ids: ["002"] },
  ])
    assert((await dispatchLabels({ ...req, ...patch })).error);
  user.viewOnly = true;
  assert((await dispatchLabels(req)).error);
  user.viewOnly = false;
  user.role = "admin";
  assert.match(
    (await dispatchLabels({ ...req, hub: "ngp" })).error,
    /origin city/,
  );
  assert.equal(batches.length, 0);
  for (const [cycle, [sender, recipient]] of Object.entries(routes)) {
    user.role = user.personId = sender;
    item.status = sender === "im" ? "in_stock" : "with_" + sender;
    item.current_holder = sender;
    data.qc_checks = [];
    const request = { ...req, cycle, sender, recipient };
    if (sender === "qc") {
      assert((await dispatchLabels(request)).error);
      data.qc_checks = [
        {
          item_id: item.item_id,
          qc_status: recipient === "im" ? "pass" : "fail",
        },
      ];
    }
    const out = await dispatchLabels(request);
    assert(!out.error, out.error);
    const [events, items, labels, checks] = batches.at(-1);
    assert.equal(
      items[0].status,
      recipient === "im" ? "pending" : "pending_" + recipient,
    );
    assert.equal(events[0].event_id, out.rows[0].id);
    assert.equal(out.rows[0].ic, "001");
    assert.equal(JSON.parse(checks).length, recipient === "qc" ? 1 : 0);
    assert.deepEqual(JSON.parse(labels), out.rows);
  }
  assert.equal(batches.length, 4);
  console.log(
    "All four sends, QC results, role checks, invalid batches, 3 mm pitch and rotation passed",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
