// node --import tsx --test scripts/test-item-history-sort.cjs
const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { JSDOM } = require("jsdom");
const { window } = new JSDOM("<main></main>", { url: "https://example.test/inventory" });
const { document, history, location } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement } = require("react");
const { createRoot } = require("react-dom/client");
const { SearchParamsContext } = require("next/dist/shared/lib/hooks-client-context.shared-runtime");
const stub = (name, exports) => { require.cache[require.resolve(name)] = { loaded: true, exports }; };
require.extensions[".css"] = m => { m.exports = {}; };
stub("next/link", "a");
stub("../src/lib/authz", { requireRole: async () => ({role:"im"}) });
stub("../src/app/inventory/actions", {});
stub("../src/app/inventory/CorrectionPanel", () => null);
stub("../src/app/inventory/[id]/RigChecks", () => null);
const { itemType } = require("../src/lib/access");
let store;
stub("../src/lib/access", { itemType, storeForAll: () => store });
const ItemPage = require("../src/app/inventory/[id]/page").default;
after(() => window.close());

for (const id of ["Power Bank - 1", "Power Bank – 2 #A & B", "Power Bank - 3"]) {
  test(`history stays on ${id} through both sorts and reload`, async () => {
    const path = `/inventory/${encodeURIComponent(id)}`;
    history.replaceState(null, "", `${path}?type=power_bank`);
    const asset = {item_id:id, item_type:"power_bank", status:"in_stock"};
    const rig = {item_id:id, item_type:"rig", status:"pending"};
    const stamp = day => `2026-12-${day}T10:00:00+05:30`;
    let reads = 0;
    store = {
      getItem: async () => rig, // The type hint must disambiguate a colliding tag.
      list: async name => name === "items" ? [rig,asset] : name === "audits"
        ? [{item_id:id, audit_id:"audit", audited_at:stamp(12)}] : [],
      getHistory: async key => {
        assert.equal(key,id);
        reads++;
        return [
          {event_id:"last", action:"receive", occurred_at:stamp(13)},
          {event_id:"first", action:"send", occurred_at:stamp(11)},
        ];
      },
    };
    const root = createRoot(document.querySelector("main"));
    const load = () => ItemPage({
      params: Promise.resolve({id:decodeURIComponent(location.pathname.slice("/inventory/".length))}),
      searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(location.search))),
    });
    let page = await load();
    // Next publishes the changed search parameters after a native history update.
    const render = () => act(() => root.render(createElement(SearchParamsContext.Provider,
      {value:new URLSearchParams(location.search)},page)));
    const button = text => [...document.querySelectorAll("button")].find(b=>b.textContent===text);
    function check(ascending) {
      assert.equal(location.pathname,path);
      const query = new URLSearchParams(location.search);
      assert.equal(query.get("type"),"power_bank");
      assert.equal(query.get("sort"),ascending ? "asc" : null);
      assert.equal(document.querySelector("h1").textContent,id);
      assert.match(document.querySelector("dl").textContent,/Asset Tag/);
      assert.equal(button(ascending ? "Oldest first" : "Newest first").getAttribute("aria-pressed"),"true");
      assert.deepEqual([...document.querySelectorAll("tbody tr")].map(r=>r.cells[1].textContent),
        ascending ? ["send","audited","receive"] : ["receive","audited","send"]);
    }
    try {
      render();
      check(false);
      act(() => button("Oldest first").click());
      render();
      check(true);
      assert.equal(reads,1);
      page = await load();
      render();
      check(true);
      act(() => button("Newest first").click());
      render();
      check(false);
      assert.equal(reads,2);
    } finally {
      act(() => root.unmount());
    }
  });
}
