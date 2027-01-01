// node --import tsx scripts/test-qc-labels.cjs — no external sends, printer or DB needed
const assert = require("node:assert/strict");
const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { exports };
};
const app = "../src/app/qc/labels/";
const { printLayout, artworkBox, stickerPdf } = require(app + "print");
const { PDFDocument, PDFName } = require("pdf-lib");
const { valid, routes } = require(app + "model");
const { receiptDetails } = require(app + "receipts");
const user = { email: "test@example.invalid", role: "im", personId: "im" };
const people = ["qc", "im", "hardware"].map((role) => ({
  person_id: role,
  role,
  name: role,
  hub: "blr",
}));
people.push(
  {person_id:"ifo1",role:"ifo",name:"Ravi",hub:"ngp"},
  {person_id:"fo1",role:"fo",name:"Test FO",hub:"blr"},
  {person_id:"inactive",role:"fo",name:"Test FO",hub:"blr",active:"false"},
);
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
const pending = { ...item, item_id: "IC-151", status: "pending" };
const store = {
  list: async (k) => data[k],
  getItemsByIds: async () =>
    new Map([
      [item.item_id, item],
      [pending.item_id, pending],
    ]),
  commitLabelBatch: async (...args) => batches.push(args),
};
stub("../src/lib/authz", { requireRole: async () => user });
const reviews = [];
stub("../src/lib/store/view-only", {
  refuseIfViewOnly: async () => assert(!user.viewOnly),
});
stub("../src/lib/store", {
  getStore: () => store,
  getSwitching: () => ({
    pool: {
      query: async (sql, params) => {
        reviews.push(params);
        const [id, value, cycles, previous] = params;
        return {
          rows:
            id === "e-100" && cycles.includes("qc-hw") && previous === null
              ? [{ isValid: value }]
              : [],
        };
      },
    },
  }),
});
stub("../src/lib/receipt-archive", {});
stub("../src/app/handover/actions", { siteUrl: async () => "" });
stub("next/server", { after: () => {} });
const { dispatchLabels, lookupRigStickers, lookupRigStatuses } = require(
  app + "actions",
);
const { setLabelValidity } = require(app + "actions");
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
      assert.equal(layout.pageHeight, layout.height);
      assert.equal(
        printLayout({ w, h, gap: 3, feed, roll: "mark" }).pageHeight,
        layout.height,
      );
      assert.equal(
        printLayout({ w, h, gap: 3, feed, roll: "continuous" }).pageHeight,
        layout.pitch,
      );
    }
  }
  assert.deepEqual(printLayout({ w: 50, h: 25, gap: 3, feed: "0" }), {
    width: 50,
    height: 25,
    pageHeight: 25,
    pitch: 28,
  });
  assert.deepEqual(printLayout({ w: 50, h: 25, gap: 3, feed: "90" }), {
    width: 25,
    height: 50,
    pageHeight: 50,
    pitch: 53,
  });
  const png = await require("sharp")({
    create: { width: 800, height: 400, channels: 3, background: "black" },
  })
    .png()
    .toBuffer();
  for (const [roll, feed, width, height] of [
    ["gap", "0", 50, 25],
    ["gap", "90", 25, 50],
    ["mark", "180", 50, 25],
    ["continuous", "0", 50, 28],
    ["continuous", "270", 25, 53],
  ]) {
    const rendered = [];
    const bytes = await stickerPdf(
      { w: 50, h: 25, gap: 3, roll, feed },
      [2, 1],
      async (i) => {
        rendered.push(i);
        return png;
      },
    );
    const pdf = await PDFDocument.load(bytes);
    const prefs = pdf.catalog.getOrCreateViewerPreferences();
    assert.equal(prefs.getPrintScaling(), "None");
    assert.equal(prefs.getPickTrayByPDFSize(), true);
    assert.equal(prefs.getDuplex(), "Simplex");
    assert.equal(prefs.getNumCopies(), 1);
    assert.equal(pdf.getPageCount(), 3);
    assert.deepEqual(rendered, [0, 1]);
    for (const page of pdf.getPages()) {
      assert(Math.abs((page.getWidth() * 25.4) / 72 - width) < 0.001);
      assert(Math.abs((page.getHeight() * 25.4) / 72 - height) < 0.001);
      const resources = page.node.Resources();
      assert.equal(resources.lookup(PDFName.of("XObject")).keys().length, 1);
      assert.equal(resources.lookup(PDFName.of("Font")).keys().length, 0);
    }
  }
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
  assert((await setLabelValidity("e-100", true, null)).error);
  assert((await dispatchLabels(req)).error);
  assert((await lookupRigStickers(["151"])).error);
  assert((await lookupRigStatuses(["151"])).error);
  user.viewOnly = false;
  assert((await setLabelValidity("e-100", "yes", null)).error);
  assert((await setLabelValidity("", false, null)).error);
  assert.equal(reviews.length, 0);
  assert((await setLabelValidity("e-100", true, null)).error); // IM can't review QC → hardware.
  user.role = "qc";
  assert.deepEqual(await setLabelValidity("e-100", false, null), {
    isValid: false,
  });
  assert((await setLabelValidity("e-100", true, false)).error); // Stale update.
  user.role = "im";
  for (const ids of [[], ["151", "151"], ["D01"], ["999"], ["001", "999"]])
    assert((await lookupRigStickers(ids)).error);
  data.qc_checks = [
    {
      item_id: "IC-151",
      qc_status: "repaired",
      recorded_at: "2026-12-30T10:00:00Z",
    },
    {
      item_id: "IC-151",
      qc_status: "fail",
      recorded_at: "2026-12-29T10:00:00Z",
    },
    { item_id: "IC-001", qc_status: "pass" },
  ];
  const before = structuredClone({ pending, item, data });
  const statuses = await lookupRigStatuses(["001", "999", "151"]);
  assert.deepEqual(statuses.missing, ["IC-999"]);
  assert.deepEqual(
    statuses.rigs.map((r) => [r.ic, r.state, r.badge, r.city]),
    [
      ["001", "in_stock", "QC PASSED", "Bangalore"],
      ["151", "pending", "RTD RIG", "Bangalore"],
    ],
  );
  assert.match(
    (await dispatchLabels({ ...req, ids: ["151"] })).error,
    /not in stock/i,
  );
  const { stickers } = await lookupRigStickers(["151", "001"]);
  assert.deepEqual(
    stickers.map((s) => [s.ic, s.status, s.badge]),
    [
      ["151", "Pending receipt", "RTD RIG"],
      ["001", "In stock", "QC PASSED"],
    ],
  );
  assert.deepEqual({ pending, item, data }, before);
  data.qc_checks.push({ item_id: "IC-001", qc_status: "repaired" });
  assert.equal((await lookupRigStickers(["001"])).stickers[0].badge, "RTD RIG");
  assert.equal(batches.length, 0);
  item.status = "damaged";
  data.qc_checks = [{ item_id: "IC-001", qc_status: "fail" }];
  const broken = (await lookupRigStatuses(["001"])).rigs[0];
  assert.equal(broken.status, "Broken");
  assert.equal(broken.badge, "QC FAIL");
  assert((await lookupRigStickers(["001"])).error);
  item.status = "in_stock";
  data.qc_checks = [];
  assert.equal((await lookupRigStatuses(["001"])).rigs[0].badge, "QC PENDING");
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
    if (cycle === "qc-im") {
      const checkout = { role: "IFO", personId: "ifo1", name: "Ravi", location: "Nagpur" };
      assert(!valid(request));
      for (const bad of [
        { role: "im" },
        { personId: "" },
        { name: "  " },
        { location: "" },
        { name: "A\nB" },
        { location: "x".repeat(81) },
      ])
        assert(!valid({ ...request, checkout: { ...checkout, ...bad } }));
      assert(!valid({ ...req, checkout }));
      assert(valid({ ...request, checkout: { ...checkout, role: "FO" } }));
      request.checkout = checkout;
    }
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
    if (cycle === "qc-im") {
      assert.equal(out.rows[0].name, "IFO - Ravi");
      assert.equal(out.rows[0].city, "Nagpur");
      assert.equal(events[0].from_id, "qc");
      assert.equal(events[0].to_id, "im");
      assert.equal(events[0].hub, "blr");
      const receipt = receiptDetails(out.rows[0], Date.now());
      assert.equal(receipt.sender, "qc");
      assert.equal(receipt.officer, "IFO - Ravi");
    }
    assert.equal(JSON.parse(checks).length, recipient === "qc" ? 1 : 0);
    assert.deepEqual(JSON.parse(labels), out.rows);
  }
  assert.equal(batches.length, 4);
  // The operator checks out a teammate's rig without impersonating the holder.
  people.push({ person_id: "qc2", role: "qc", name: "Other QC", hub: "blr" });
  user.role = user.personId = "qc";
  const teamRequest = {
    ...req,
    sender: "qc",
    recipient: "im",
    cycle: "qc-im",
    checkout: { role: "FO", personId: "fo1", name: "Test FO", location: "Bangalore" },
  };
  item.status = "with_qc";
  item.current_holder = "qc2";
  data.qc_checks = [
    {
      item_id: item.item_id,
      qc_status: "pass",
      recorded_at: "2026-12-30T10:00:00Z",
    },
    {
      item_id: item.item_id,
      qc_status: "fail",
      recorded_at: "2026-12-29T10:00:00Z",
    },
    { item_id: pending.item_id, qc_status: "pass" },
  ];
  assert((await dispatchLabels({ ...teamRequest, sender: "qc2" })).error);
  for (const invalid of [{personId:"inactive"}, {personId:"missing"}, {name:"Other"}, {role:"IFO"}]) {
    assert.match((await dispatchLabels({...teamRequest, checkout:{...teamRequest.checkout,...invalid}})).error, /select a name again/);
  }
  assert.equal(batches.length, 4);
  const shared = await dispatchLabels(teamRequest);
  assert(!shared.error, shared.error);
  const [sent, updated, , , expected] = batches.at(-1);
  assert.equal(sent[0].from_id, "qc");
  assert.equal(sent[0].recorded_by, user.email);
  assert.match(sent[0].note, /Sent on behalf of Other QC/);
  assert.equal(shared.rows[0].sentBy, "qc");
  assert.equal(updated[0].status, "pending");
  assert.equal(updated[0].current_holder, "im");
  assert.equal(JSON.parse(expected)[0].current_holder, "qc2");
  assert.equal(item.current_holder, "qc2");
  const bulk = { ...teamRequest, ids: ["001", "151"] };
  pending.current_holder = "qc";
  for (const status of ["pending_qc", "with_hardware", "with_fo", "in_stock"]) {
    pending.status = status;
    const rejected = await dispatchLabels(bulk);
    assert.match(rejected.error, /with the QC team.*IC-151/);
  }
  assert.equal(batches.length, 5);
  pending.status = "with_qc";
  assert(!(await dispatchLabels(bulk)).error);
  const [mixed] = batches.at(-1);
  assert.equal(mixed.length, 2);
  assert.match(mixed[0].note, /on behalf of Other QC/);
  assert.doesNotMatch(mixed[1].note, /on behalf/);
  data.qc_checks.push({
    item_id: item.item_id,
    qc_status: "fail",
    recorded_at: "2026-12-30T11:00:00Z",
  });
  assert.match(
    (await dispatchLabels(teamRequest)).error,
    /Only QC-passed rigs/,
  );
  assert(
    (
      await dispatchLabels({
        ...req,
        sender: "qc",
        recipient: "hardware",
        cycle: "qc-hw",
      })
    ).error,
  );
  assert.equal(batches.length, 6);
  console.log(
    "All four sends, QC results, role checks, invalid batches, 3 mm pitch and rotation passed",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
