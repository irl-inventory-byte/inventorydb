// node --import tsx scripts/test-analytics-overview.cjs
const assert = require("node:assert/strict");
const { window } = new (require("jsdom").JSDOM)("<main></main>", {
  url: "https://example.test/qc-tracker?view=analytics",
});
const { document } = window;
Object.assign(globalThis, {
  window,
  self: window,
  document,
  FormData: window.FormData,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
require.extensions[".css"] = (m) =>
  (m.exports = new Proxy({}, { get: (_, key) => (key === "__esModule" ? false : key) }));
const { act, createElement: h } = require("react");
const root = require("react-dom/client").createRoot(document.querySelector("main"));
const app = "../src/app/qc-tracker/";
const submissions = [];
require.cache[require.resolve("../src/app/FilterForm")] = {
  exports: ({ onSubmit, ...props }) =>
    h("form", {
      ...props,
      onSubmit: (e) => {
        onSubmit(e);
        if (!e.defaultPrevented) submissions.push(Object.fromEntries(new FormData(e.currentTarget)));
        e.preventDefault();
      },
    }),
};
const Filter = require(app + "AnalyticsFilters").default;
const Summary = require(app + "TicketSummary").default;
const { ticketOverview } = require(app + "analytics-overview");
const { matchingBookings } = require(app + "analytics-data");
const { previousRange, selectedPeriod } = require(app + "analytics-period");
const { currentAllocations } = require("../src/lib/qc-cycle");
const get = (s) => document.querySelector(s);
const all = (s) => [...document.querySelectorAll(s)];
const btn = (name) => all("button").find((b) => b.textContent.trim() === name);
const click = async (b) => act(async () => b.click());
const today = "2028-03-31";
const now = Date.parse(today + "T12:00:00+05:30");
const stamp = (d, hm) => `2028-03-${d}T${hm}:00+05:30`;
const hubs = [
  { hub_id: "a", city: "Bangalore", name: "Hub A" },
  { hub_id: "b", city: "Bengaluru", name: "Hub B" },
  { hub_id: "c", city: "Pune", name: "Pune" },
];
const filters = { from: today, to: today, fo: "", ops: "", hub: "", period: "today" };
const base = {
  booking_id: "a",
  fo_name: "Example FO",
  fo_phone: "555 123",
  rigs: "1",
  report_at: stamp(31, "08:00"),
  created_at: stamp(29, "07:00"),
  hub: "a",
  created_by_name: "Sample Ops",
};
const rows = currentAllocations(
  [
    ...Array.from({ length: 42 }, (_, i) => ({
      ...base,
      booking_id: "done" + i,
      reported_at: stamp(31, "08:16"),
      exit_at: stamp(31, "09:00"),
      late_booking: "yes",
    })),
    { ...base, booking_id: "cancelled", hub: "b", cancel_at: stamp(31, "07:55"), late_booking: "yes" },
    { ...base, booking_id: "no-show", hub: "c" },
    { ...base, booking_id: "leave", leave_at: stamp(31, "06:00") },
    { ...base, booking_id: "yesterday", report_at: stamp(30, "08:00") }, // auto-cancelled at midnight, no-show at noon
    {
      ...base,
      booking_id: "later",
      report_at: stamp(30, "10:00"),
      reported_at: stamp(30, "10:15"),
      exit_at: stamp(30, "12:01"),
    },
    { ...base, booking_id: "not-created", report_at: stamp(30, "14:00"), created_at: stamp(30, "12:01") },
  ],
  [],
  now,
);
const overview = (f) => ticketOverview(rows, matchingBookings(rows, f), hubs, f, now);
(async () => {
  assert.deepEqual(previousRange("2028-03-01", today, "month"), { from: "2028-02-01", to: "2028-02-29" });
  assert.deepEqual(previousRange("2028-01-01", "2028-01-07", "week"), { from: "2027-12-25", to: "2027-12-31" });
  assert.equal(selectedPeriod("2028-01-01", "2028-01-07", "2028-01-07", "month"), "month");
  assert.deepEqual(previousRange("2028-03-02", "2028-03-04", "custom"), { from: "2028-02-28", to: "2028-03-01" });
  const data = overview(filters);
  assert.deepEqual(data.prior, {
    total: 2,
    completed: 0,
    no_show: 1,
    cancelled: 0,
    open: 1,
    leave: 0,
    late: 0,
    lateBooking: 0,
    lateFo: 0,
    both: 0,
  });
  assert.deepEqual(
    data.cities.map((c) => [c.name, c.total, c.done]),
    [
      ["Bangalore", 44, 42],
      ["Pune", 1, 0],
    ],
  );
  assert.equal(overview({ ...filters, fo: "555-123", hub: "b" }).current.total, 1);
  await act(async () => root.render(h(Summary, { overview: data })));
  assert.match(get(".foot").textContent, /1 on leave/);
  const tiles = all("button[aria-haspopup=dialog]");
  assert.deepEqual(
    tiles.map((t) => Number(t.querySelector(".value b").textContent)),
    [42, 1, 1, 42],
  );
  for (const tile of tiles) {
    const count = Number(tile.querySelector(".value b").textContent);
    await click(tile);
    assert(get("dialog[open]"));
    if (count > 40) {
      assert.equal(all("dialog li").length, 40);
      await click(btn("Show more"));
    }
    assert.equal(all("dialog li").length, count);
    assert.equal(new Set(all("dialog li").map((n) => n.querySelector(".meta span").textContent)).size, count);
    await click(btn("Close"));
    assert(!get("dialog"));
  }
  await act(async () =>
    root.render(
      h(Filter, {
        filters: { ...filters, hub: "b", ops: "Sample Ops", fo: "555" },
        today,
        hubs,
        opsNames: ["Sample Ops"],
        team: "QC",
      }),
    ),
  );
  for (const [label, from] of [
    ["7 days", "2028-03-25"],
    ["This month", "2028-03-01"],
    ["Today", today],
  ]) {
    await click(btn(label));
    const result = submissions.at(-1);
    assert.deepEqual(
      [result.from, result.to, result.hub, result.ops, result.fo, result.team],
      [from, today, "b", "Sample Ops", "555", "QC"],
    );
    assert.equal(btn(label).getAttribute("aria-pressed"), "true");
  }
  await click(btn("Custom"));
  assert.equal(document.activeElement.name, "from");
  const field = get("[name=from]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(field, "2028-04-01");
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(btn("Show"));
  assert.equal(submissions.length, 3);
  assert.match(get("[role=alert]").textContent, /before/);
  await act(async () => root.unmount());
  window.close();
  console.log(
    "Passed: all four lists and pagination, same-time comparison, city aliases, leap-month, preserved filters and invalid range",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
