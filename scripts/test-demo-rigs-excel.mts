import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QcChip } from "../src/app/demo-rigs/chips";
import { DEMO_RIGS_HEADER, demoRigFiltersFrom, demoRigsExcelHref, demoRigsWorkbook } from "../src/lib/demo-rigs-excel";
import { cleanDemoRigFilters, demoRigRows, ignoredDemoRigFilterNote, filterDemoRigs, type DemoRigFilters, type DemoRigRow } from "../src/lib/rsm";
import { formatIst } from "../src/lib/time";
import { readXlsx } from "../src/lib/xlsx-read";
import type { Item, Person } from "../src/lib/schema";

// Demo rigs Excel (/api/demo-rigs): for the same filters it lists exactly the rigs the Demo rigs page shows,
// in the same order, with the same RSM, city, state, days held, sender and QC.
const hubs = [
  { hub_id: "bangalore", name: "Bangalore", city: "Bangalore" },
  { hub_id: "hyderabad", name: "Hyderabad", city: "Hyderabad" },
  { hub_id: "navi", name: "Navi Mumbai", city: "Navi Mumbai & Thane" }, // a city that needs escaping in a link
];
const person = (id: string, name: string, role: Person["role"], hub: string): Person => ({
  person_id: id,
  name,
  role,
  hub,
  linked_user: "",
  active: "true",
  demo_rig_manager: "",
});
const people = [
  person("varun", "Varun Kamath", "internal", "bangalore"),
  person("rsm-rahul", "Rahul S", "rsm", "hyderabad"),
  person("rsm-priya", "Priya M", "rsm", "bangalore"),
  person("rsm-sam", "Sam D", "rsm", "navi"),
];
const item = (id: string, over: Partial<Item>): Item => ({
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
const now = Date.parse("2026-12-18T12:00:00+05:30");
const items = [
  // With Rahul 35 days (amber on the page), RTD.
  item("RIG-101", { status: "with_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad", last_event_id: "e1", brand: "DJI", model: "Mini 4" }),
  // With Rahul 45 days (red on the page), QC passed.
  item("RIG-102", { status: "with_rsm", current_holder: "rsm-rahul", current_hub: "hyderabad", last_event_id: "e2", brand: "DJI", model: "Air 3" }),
  // With Priya 3 days.
  item("RIG-201", { status: "with_rsm", current_holder: "rsm-priya", current_hub: "bangalore", last_event_id: "e3" }),
  // On its way to Sam (not received), sent 31 days ago: on the way never counts as held over 30 days.
  item("RIG-301", { status: "pending_rsm", current_holder: "rsm-sam", current_hub: "navi", last_event_id: "e4", brand: "Parrot" }),
  // On its way to Priya, sent today; its event is missing, so the item's updated_at is used.
  item("rig-202", { status: "pending_rsm", current_holder: "rsm-priya", current_hub: "bangalore", last_event_id: "gone", updated_at: "2026-12-18T09:00:00+05:30" }),
  // Not demo rigs: in stock, back with a manager, and an SD card.
  item("RIG-900", {}),
  item("RIG-901", { status: "pending", current_holder: "varun", last_event_id: "e5" }),
  item("SD-1", { item_type: "sd_card", status: "with_rsm", current_holder: "rsm-rahul" }),
];
const events = new Map([
  ["e1", { occurred_at: "2026-11-13T10:00:00+05:30", from_person: "Varun Kamath" }],
  ["e2", { occurred_at: "2026-11-03T09:30:00+05:30", from_person: "Varun Kamath" }],
  ["e3", { occurred_at: "2026-12-15T11:00:00+05:30", from_id: "varun" }], // sender named from People
  ["e4", { occurred_at: "2026-11-17T08:00:00+05:30", from_person: "admin@x.com" }],
  ["e5", { occurred_at: "2026-12-18T08:00:00+05:30", from_person: "Rahul S" }],
]);
const qc = new Map([
  ["RIG-101", "repaired"],
  ["RIG-102", "pass"],
  ["RIG-201", "pass"],
  ["RIG-301", "fail"],
]);
const all = demoRigRows(items, events, people, hubs, qc, now);

/** The rows the page shows for these filters (page.tsx: filterDemoRigs on its search params). */
const pageRows = (f: Partial<DemoRigFilters>) => filterDemoRigs(all, { rsm: "", city: "", state: "", qc: "", q: "", ...f });

/** The Excel the page's Download link gives for these filters, read back as text cells (route.ts). */
function excelFor(f: Partial<DemoRigFilters>): string[][] {
  const href = demoRigsExcelHref({ rsm: "", city: "", state: "", qc: "", q: "", ...f });
  const filters = demoRigFiltersFrom(new URL(href, "https://x.test").searchParams);
  const [sheet, ...rest] = readXlsx(demoRigsWorkbook(filterDemoRigs(all, filters)));
  assert.equal(rest.length, 0, "one sheet");
  assert.equal(sheet.name, "Demo rigs");
  assert.deepEqual(sheet.values[0], DEMO_RIGS_HEADER);
  return sheet.values.slice(1);
}

/** Each Excel row must be the page row for the same rig, cell by cell. */
function sameAsPage(label: string, f: Partial<DemoRigFilters>, expectIds: string[]) {
  const page = pageRows(f);
  const excel = excelFor(f);
  assert.deepEqual(page.map((r) => r.itemId), expectIds, `${label}: page rigs`);
  assert.deepEqual(excel.map((r) => r[0]), expectIds, `${label}: Excel rigs, in the page's order`);
  excel.forEach((cells, i) => {
    const r: DemoRigRow = page[i];
    assert.deepEqual(
      cells,
      [
        r.itemId,
        r.brandModel,
        r.rsm,
        r.city,
        r.stateLabel,
        r.since ? formatIst(r.since) : "",
        String(r.days),
        r.sentBy,
        r.qc === "repaired" ? "RTD" : r.qc === "pass" ? "QC passed" : r.qc === "fail" ? "QC failed" : "QC pending",
      ],
      `${label}: ${r.itemId}`,
    );
  });
}

// The rows themselves: rig, RSM, city, state, days held, sender, QC, newest-held last.
const byId = new Map(all.map((r) => [r.itemId, r]));
assert.deepEqual(all.map((r) => r.itemId), ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
assert.deepEqual(
  [byId.get("RIG-102")!.days, byId.get("RIG-101")!.days, byId.get("RIG-301")!.days, byId.get("RIG-201")!.days, byId.get("rig-202")!.days],
  [45, 35, 31, 3, 0],
);
const full = excelFor({});
const row = (id: string) => full.find((r) => r[0] === id)!;
assert.deepEqual(row("RIG-101"), ["RIG-101", "DJI Mini 4", "Rahul S", "Hyderabad", "With RSM", formatIst("2026-11-13T10:00:00+05:30"), "35", "Varun Kamath", "RTD"]);
assert.deepEqual(row("RIG-102"), ["RIG-102", "DJI Air 3", "Rahul S", "Hyderabad", "With RSM", formatIst("2026-11-03T09:30:00+05:30"), "45", "Varun Kamath", "QC passed"]);
assert.deepEqual(row("RIG-201"), ["RIG-201", "", "Priya M", "Bangalore", "With RSM", formatIst("2026-12-15T11:00:00+05:30"), "3", "Varun Kamath", "QC passed"]);
assert.deepEqual(row("RIG-301"), ["RIG-301", "Parrot", "Sam D", "Navi Mumbai & Thane", "On the way", formatIst("2026-11-17T08:00:00+05:30"), "31", "admin@x.com", "QC failed"]);
assert.deepEqual(row("rig-202"), ["rig-202", "", "Priya M", "Bangalore", "On the way", formatIst("2026-12-18T09:00:00+05:30"), "0", "—", "QC pending"]);
assert.ok(!full.some((r) => ["RIG-900", "RIG-901", "SD-1"].includes(r[0])), "only demo rigs");

// Same rigs, same cells as the page, for every filter the page offers.
sameAsPage("no filters", {}, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
sameAsPage("held over 30 days", { state: "long" }, ["RIG-102", "RIG-101"]);
sameAsPage("with RSM", { state: "with" }, ["RIG-102", "RIG-101", "RIG-201"]);
sameAsPage("on the way", { state: "on_way" }, ["RIG-301", "rig-202"]);
sameAsPage("one RSM", { rsm: "rsm-priya" }, ["RIG-201", "rig-202"]);
sameAsPage("city with & in it", { city: "Navi Mumbai & Thane" }, ["RIG-301"]);
sameAsPage("rig search, any case", { q: "rig-20" }, ["RIG-201", "rig-202"]);
sameAsPage("brand search", { q: "mini" }, ["RIG-101"]);
sameAsPage("RSM + over 30 days", { rsm: "rsm-rahul", state: "long" }, ["RIG-102", "RIG-101"]);
sameAsPage("RSM + city that don't meet", { rsm: "rsm-rahul", city: "Bangalore" }, []);
sameAsPage("QC passed", { qc: "pass" }, ["RIG-102", "RIG-201"]);
sameAsPage("RTD", { qc: "repaired" }, ["RIG-101"]);
sameAsPage("QC failed", { qc: "fail" }, ["RIG-301"]);
sameAsPage("QC pending (no result yet)", { qc: "qc_pending" }, ["rig-202"]);
sameAsPage("RSM + QC passed", { rsm: "rsm-rahul", qc: "pass" }, ["RIG-102"]);
sameAsPage("on the way + QC failed", { state: "on_way", qc: "fail" }, ["RIG-301"]);
sameAsPage("RSM + QC that don't meet", { rsm: "rsm-priya", qc: "fail" }, []);

// An old or mistyped QC or state value (?qc=passed) is ignored the same way on the page and in the Excel:
// every rig the other filters allow, not "No demo rigs match", and the page is told what was ignored.
sameAsPage("unknown QC value", { qc: "passed" }, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
sameAsPage("unknown QC value + RSM", { rsm: "rsm-priya", qc: "PASS" }, ["RIG-201", "rig-202"]);
sameAsPage("unknown state value", { state: "held" }, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
sameAsPage("unknown state + known QC", { state: "onway", qc: "fail" }, ["RIG-301"]);
assert.deepEqual(cleanDemoRigFilters({ rsm: "", city: "", state: "held", qc: "passed", q: "" }), {
  filters: { rsm: "", city: "", state: "", qc: "", q: "" },
  ignored: [
    { key: "state", value: "held" },
    { key: "qc", value: "passed" },
  ],
});
assert.deepEqual(cleanDemoRigFilters({ rsm: "", city: "", state: "long", qc: "qc_pending", q: "" }).ignored, [], "known values kept");
assert.deepEqual(
  demoRigFiltersFrom(new URLSearchParams("qc=passed&state=with")),
  { rsm: "", city: "", state: "with", qc: "", q: "" },
  "the download drops an unknown QC value from its link",
);

// An RSM or city no demo rig has (a removed RSM's id in an old link, a mistyped city) is ignored the same way
// on the page and in the Excel: the dropdown would read "All RSMs"/"All cities", so the list is not left empty,
// and the page names the value it ignored.
sameAsPage("removed RSM", { rsm: "rsm-gone" }, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
sameAsPage("mistyped city", { city: "Bengaluru" }, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
sameAsPage("removed RSM + known city", { rsm: "rsm-gone", city: "Hyderabad" }, ["RIG-102", "RIG-101"]);
sameAsPage("known RSM + mistyped city + QC", { rsm: "rsm-priya", city: "Bengaluru", qc: "pass" }, ["RIG-201"]);

// A city that differs only in case or spaces (?city=bangalore) still filters, on the page and in the Excel,
// and is not reported as ignored: it becomes the rigs' own spelling, so the dropdown shows it selected.
const bangalore = pageRows({ city: "Bangalore" }).map((r) => r.itemId);
assert.ok(bangalore.length > 0 && bangalore.length < all.length, "Bangalore is a real, narrowing filter");
sameAsPage("city in lower case", { city: "bangalore" }, bangalore);
sameAsPage("city in upper case with spaces", { city: "  BANGALORE " }, bangalore);
sameAsPage("city with & in other case and doubled spaces", { city: "navi  mumbai & thane" }, ["RIG-301"]);
sameAsPage("known RSM + lower-case city + QC", { rsm: "rsm-priya", city: "bangalore", qc: "pass" }, ["RIG-201"]);
assert.deepEqual(cleanDemoRigFilters({ rsm: "", city: " bangalore ", state: "", qc: "", q: "" }, all), {
  filters: { rsm: "", city: "Bangalore", state: "", qc: "", q: "" },
  ignored: [],
});
sameAsPage("RSM with no rigs (not an RSM row)", { rsm: "varun" }, ["RIG-102", "RIG-101", "RIG-301", "RIG-201", "rig-202"]);
assert.deepEqual(cleanDemoRigFilters({ rsm: "rsm-gone", city: "Bengaluru", state: "with", qc: "", q: "" }, all), {
  filters: { rsm: "", city: "", state: "with", qc: "", q: "" },
  ignored: [
    { key: "rsm", value: "rsm-gone" },
    { key: "city", value: "Bengaluru" },
  ],
});
assert.deepEqual(
  cleanDemoRigFilters({ rsm: "rsm-sam", city: "Navi Mumbai & Thane", state: "", qc: "", q: "" }, all).ignored,
  [],
  "an RSM and city some rig has are kept",
);
assert.deepEqual(
  cleanDemoRigFilters({ rsm: "rsm-gone", city: "Bengaluru", state: "", qc: "", q: "" }).ignored,
  [],
  "without the rows, RSM and city can't be checked (the download's link reader)",
);
assert.equal(ignoredDemoRigFilterNote({ key: "rsm", value: "rsm-gone" }), "Ignored RSM filter “rsm-gone”: no demo rig is with that RSM, so showing all RSMs.");
assert.equal(ignoredDemoRigFilterNote({ key: "city", value: "Bengaluru" }), "Ignored city filter “Bengaluru”: no demo rig is in that city, so showing all cities.");
assert.equal(ignoredDemoRigFilterNote({ key: "qc", value: "passed" }), "Ignored unknown QC result filter “passed”: showing all QC results.");
assert.equal(ignoredDemoRigFilterNote({ key: "state", value: "held" }), "Ignored unknown state filter “held”: showing all states.");
// The Excel link for a removed RSM still reads back as asked, and the download's rows drop it like the page.
const goneHref = demoRigsExcelHref({ rsm: "rsm-gone", city: "", state: "", qc: "", q: "" });
assert.deepEqual(demoRigFiltersFrom(new URL(goneHref, "https://x.test").searchParams).rsm, "rsm-gone");

// The link carries only the filters in use, and reads back unchanged.
assert.equal(demoRigsExcelHref({ rsm: "", city: "", state: "", qc: "", q: "" }), "/api/demo-rigs?");
const href = demoRigsExcelHref({ rsm: "rsm-sam", city: "Navi Mumbai & Thane", state: "", qc: "", q: "RIG 3" });
assert.ok(!href.includes("state=") && !href.includes("qc=") && href.includes("rsm=rsm-sam"), href);
assert.deepEqual(demoRigFiltersFrom(new URL(href, "https://x.test").searchParams), { rsm: "rsm-sam", city: "Navi Mumbai & Thane", state: "", qc: "", q: "RIG 3" });
const qcHref = demoRigsExcelHref({ rsm: "", city: "", state: "with", qc: "qc_pending", q: "" });
assert.equal(qcHref, "/api/demo-rigs?state=with&qc=qc_pending");
assert.deepEqual(demoRigFiltersFrom(new URL(qcHref, "https://x.test").searchParams), { rsm: "", city: "", state: "with", qc: "qc_pending", q: "" });
assert.deepEqual(demoRigFiltersFrom(new URLSearchParams()), { rsm: "", city: "", state: "", qc: "", q: "" }, "no filters: every demo rig");

// The page's QC chip and the Excel's QC cell use the same wording for every QC code, including one the app
// doesn't know (shown as the raw code), so a later edit to either can't make them disagree.
const qcWording: [string, string][] = [
  ["pass", "QC passed"],
  ["repaired", "RTD"],
  ["fail", "QC failed"],
  ["qc_pending", "QC pending"],
  ["needs_recheck", "needs_recheck"],
];
const chipText = (code: string) =>
  renderToStaticMarkup(createElement(QcChip, { qc: code })).replace(/<[^>]*>/g, "").replace(/&amp;/g, "&");
const [qcSheet] = readXlsx(demoRigsWorkbook(qcWording.map(([code], i) => ({ ...all[0], itemId: `QC-${i}`, qc: code }))));
const excelQc = qcSheet.values.slice(1).map((cells) => cells[DEMO_RIGS_HEADER.length - 1]);
qcWording.forEach(([code, expected], i) => {
  assert.equal(chipText(code), expected, `page chip wording for QC "${code}"`);
  assert.equal(excelQc[i], expected, `Excel wording for QC "${code}"`);
  assert.equal(chipText(code), excelQc[i], `page chip and Excel agree for QC "${code}"`);
});

// No demo rigs: just the heading row.
const [empty] = readXlsx(demoRigsWorkbook([]));
assert.deepEqual(empty.values, [DEMO_RIGS_HEADER]);

console.log("Demo rigs Excel: all checks passed");
