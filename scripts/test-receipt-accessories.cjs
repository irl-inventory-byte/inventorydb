// node --import tsx scripts/test-receipt-accessories.cjs — no database or email.
const assert = require("node:assert/strict");
const React = (global.React = require("react"));
const { renderToStaticMarkup } = require("react-dom/server");
const { JSDOM } = require("jsdom");
const {
  receiptDetails,
  checkoutNote,
} = require("../src/lib/receipt-accessories");
const issued = "Face Mask and Headcap issued to the FO.";
const base = {
  batch_id: "b-test",
  action: "check_out",
  status_after: "with_fo",
  from_person: "Desk",
  to_person: "Officer",
  occurred_at: "2026-12-30T11:07:00+05:30",
};
let events = ["IC-001", "IC-002"].map((item_id) =>
  Object.freeze({ ...base, item_id, note: `${issued} Return by Friday` }),
);
const edits = [];
const store = {
  list: async (key) =>
    key === "items"
      ? events.map(({ item_id }) => ({ item_id, item_type: "rig" }))
      : [],
  events: async () => events,
  receipts: async () => ({
    total: 1,
    rows: [{ head: events[0], items: events.length }],
    groups: [],
  }),
  upsert: async (key, rows) => {
    assert.equal(key, "events");
    events = rows;
  },
  logReceiptEdit: async (edit) => edits.push(edit),
};
const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { exports };
};
require.extensions[".css"] = () => {};
stub("../src/lib/authz", { requireRole: async () => ({ role: "admin" }) });
stub("../src/lib/store", { getStore: () => store });
stub("../src/lib/access", { VIEW_ROLES: ["admin"], storeForAll: () => store });
stub("../src/app/FilterForm", { __esModule: true, default: () => null });
stub("next/headers", {
  headers: async () => new Headers({ host: "example.test" }),
});
stub("next/cache", { revalidatePath: () => {} });
stub("next/navigation", {
  redirect: (path) => {
    throw Error(path);
  },
});
const list = require("../src/app/handover/receipts/page").default;
const receipt = require("../src/app/handover/receipt/[batch]/page").default;
const { updateReceiptNote } = require("../src/app/handover/receipts/actions");
const render = async (page) =>
  new JSDOM(renderToStaticMarkup(await page)).window.document;
async function check(yes, note) {
  const doc = await render(
    receipt({ params: Promise.resolve({ batch: base.batch_id }) }),
  );
  const fields = Object.fromEntries(
    [...doc.querySelectorAll("dt")].map((el) => [
      el.textContent,
      el.nextElementSibling.textContent,
    ]),
  );
  assert.equal(fields.Accessories, undefined);
  const lines = [...doc.querySelectorAll("p")].filter(
    el => el.textContent === "Extra accessories - Face Mask and Headcap",
  );
  assert.equal(lines.length, yes ? 1 : 0);
  if (yes) {
    const tables = [...doc.querySelectorAll("table")];
    assert.equal(lines[0].previousElementSibling.querySelector("table"), tables.at(-1));
    assert.match(lines[0].nextElementSibling.textContent, /^Total items2/);
    assert(!doc.body.textContent.includes(issued));
  }
  assert.equal(fields.Note, note || undefined);
  assert.match(fields.Items, /^2 items/);
  const table = await render(list({}));
  const cell = (name) =>
    table.querySelector("tbody tr").cells[
      [...table.querySelectorAll("th")].findIndex(
        (el) => el.textContent === name,
      )
    ].textContent;
  assert.equal(cell("Items"), "2");
  assert.equal(cell("Extra accessories"), yes ? "Face Mask and Headcap" : "—");
  const headings = [...table.querySelectorAll("th")].map(el => el.textContent);
  assert.equal(headings[headings.indexOf("Items") + 1], "Extra accessories");
  assert.equal(cell("Note"), note || "—");
  assert.equal(table.querySelector("textarea[name=note]").value, note);
}
async function edit(note) {
  const form = new FormData();
  form.set("batch", base.batch_id);
  form.set("note", note);
  await assert.rejects(updateReceiptNote(form), /saved=b-test/);
  assert(events.every((e) => receiptDetails(e).note === note));
}
(async () => {
  await check(true, "Return by Friday");
  await edit("");
  await check(true, "");
  assert.equal(edits[0].old_value, "Return by Friday");
  await edit("Keep <both> together");
  await check(true, "Keep <both> together");
  events = events.map((e) => ({ ...e, note: "" }));
  await check(false, "");
  await edit("Return by Friday");
  await check(false, "Return by Friday");
  for (const note of [issued, `Notes: ${issued}`, `[Note] ${issued}`]) {
    assert.deepEqual(
      receiptDetails({ ...base, note: checkoutNote(note, false) }),
      { accessories: "", note },
    );
  }
  for (const override of [{ action: "receive" }, { status_after: "with_qc" }]) {
    assert.deepEqual(receiptDetails({ ...base, ...override, note: issued }), {
      accessories: "",
      note: issued,
    });
  }
  console.log(
    "Receipt and list: accessory separation, counts, original notes, edits and clear passed",
  );
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
