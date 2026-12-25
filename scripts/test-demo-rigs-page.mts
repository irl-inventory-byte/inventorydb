import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { encode } from "@auth/core/jwt";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppUser, Item, Person, Role } from "../src/lib/schema";

// Demo rigs page (/demo-rigs) with an old link: an RSM no demo rig is with any more (left, or their rigs were
// all moved) and a QC value the page does not know. Renders the real page component as a signed-in Admin on
// the memory store and checks it still names both ignored filters, leaves the RSM dropdown on "All RSMs" and
// lists every demo rig. test-demo-rigs-excel.mts checks the filter cleaning itself; this catches a page edit
// that stops showing the notes or applies the stale filters anyway.
// Replaced outside the Next.js server: "next/headers" (scripts/next-request-stub.mjs, as in the demo rigs
// access check), CSS modules (no bundler) and the client-only Back link (needs the app router mounted).
process.env.STORE = "memory";
process.env.AUTH_SECRET = "test-demo-rigs-page-secret-not-used-anywhere-else";
delete process.env.AUTH_URL;
delete process.env.NEXTAUTH_URL;

const stub = new URL("./next-request-stub.mjs", import.meta.url).href;
const cssModule = new URL("./css-module-stub.cjs", import.meta.url).href;
const backLink = new URL("./back-link-stub.cjs", import.meta.url).href;
// registerHooks is in Node 22.15+ (the app runs on 24); this project's Node types predate it.
type Resolve = (specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers" || specifier === "next/headers.js") return { url: stub, shortCircuit: true };
    if (specifier.endsWith(".module.css")) return { url: cssModule, format: "commonjs", shortCircuit: true };
    if (/(^|\/)BackLink(\.tsx)?$/.test(specifier)) return { url: backLink, format: "commonjs", shortCircuit: true };
    return next(specifier, context);
  },
});

const COOKIE = "__Secure-authjs.session-token";
const testRequest = { headers: {} as Record<string, string>, cookies: {} as Record<string, string> };
(globalThis as { __testRequest?: typeof testRequest }).__testRequest = testRequest;

const { getStore } = await import("../src/lib/store");
const { ignoredDemoRigFilterNote } = await import("../src/lib/rsm");
const { default: DemoRigsPage } = await import("../src/app/demo-rigs/page");

const store = getStore();
await store.init();

const person = (id: string, name: string, role: Role, hub: string): Person =>
  ({ person_id: id, name, role, hub, linked_user: "", active: "true", mobile: "9999999999", demo_rig_manager: "" }) as Person;
await store.upsert("hubs", [
  { hub_id: "bangalore", name: "Bangalore", city: "Bangalore", is_central: "", active: "true" },
  { hub_id: "hyderabad", name: "Hyderabad", city: "Hyderabad", is_central: "", active: "true" },
]);
await store.upsert("people", [
  person("rsm-rahul", "Rahul S", "rsm", "hyderabad"),
  person("rsm-priya", "Priya M", "rsm", "bangalore"),
  // Had a demo rig when the link was shared; has none now.
  { ...person("rsm-gone", "Gone K", "rsm", "bangalore"), active: "false" },
]);
await store.upsert("users", [{ email: "mjoshi@ailabs.instawork.com", role: "admin", person_id: "", active: "true", secondary_role: "" } as AppUser]);
const rig = (id: string, holder: string, hub: string, status: Item["status"]): Item => ({
  item_id: id,
  item_type: "rig",
  home_hub: "bangalore",
  current_hub: hub,
  status,
  current_holder: holder,
  last_event_id: "",
  updated_at: "2026-12-01T10:00:00+05:30",
  attributes: "",
  prism_no: "",
  brand: "DJI",
  model: "Mini 4",
  price: "",
});
const rigs = [
  rig("RIG-101", "rsm-rahul", "hyderabad", "with_rsm"),
  rig("RIG-102", "rsm-rahul", "hyderabad", "with_rsm"),
  rig("RIG-201", "rsm-priya", "bangalore", "with_rsm"),
  rig("RIG-202", "rsm-priya", "bangalore", "pending_rsm"),
];
await store.upsert("items", rigs);

testRequest.cookies = {
  [COOKIE]: await encode({
    secret: process.env.AUTH_SECRET!,
    salt: COOKIE,
    token: { name: "mjoshi@ailabs.instawork.com", email: "mjoshi@ailabs.instawork.com", sub: "mjoshi@ailabs.instawork.com", role: "admin", roleRaw: "admin", personId: "" },
  }),
};
testRequest.headers = {
  host: "inventory.example.com",
  "x-forwarded-proto": "https",
  cookie: Object.entries(testRequest.cookies).map(([k, v]) => `${k}=${v}`).join("; "),
};

async function render(query: Record<string, string>): Promise<string> {
  try {
    return renderToStaticMarkup(await DemoRigsPage({ searchParams: Promise.resolve(query) }));
  } catch (err) {
    const digest = String((err as { digest?: string }).digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) throw new Error(`page redirected to ${digest.split(";")[2]}`);
    throw err;
  }
}
// The markup escapes quotes; compare against the same escaping.
const html = (s: string) => renderToStaticMarkup(createElement(Fragment, null, s));
/** The <select name=…> element's markup. */
const select = (page: string, name: string) => {
  const m = page.match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`));
  assert.ok(m, `the ${name} dropdown should be on the page`);
  return m[0];
};
const selected = (sel: string) => [...sel.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].filter((o) => /\bselected\b/.test(o[1])).map((o) => o[2]);

// Old link: removed RSM and a misspelt QC value.
const page = await render({ rsm: "rsm-gone", qc: "passed" });
const notes = [ignoredDemoRigFilterNote({ key: "rsm", value: "rsm-gone" }), ignoredDemoRigFilterNote({ key: "qc", value: "passed" })];
assert.match(notes[0], /RSM/);
assert.match(notes[1], /QC/);
const status = page.match(/<p[^>]*role="status"[^>]*>([\s\S]*?)<\/p>/);
assert.ok(status, "the ignored-filter note should be shown for an old link");
for (const note of notes) assert.ok(status[1].includes(html(note)), `the page should say: ${note}`);
assert.deepEqual(selected(select(page, "rsm")), ["All RSMs"], "the RSM dropdown should show All RSMs, not the removed RSM");
assert.ok(!select(page, "rsm").includes("rsm-gone"), "the removed RSM must not be offered");
assert.deepEqual(selected(select(page, "qc")), ["All QC results"], "the QC dropdown should show All QC results");
for (const r of rigs) assert.ok(page.includes(`>${r.item_id}</strong>`), `every demo rig should be listed (missing ${r.item_id})`);
assert.ok(page.includes(`Showing ${rigs.length} of ${rigs.length}.`), "the count should show every demo rig");
assert.ok(!page.includes("No demo rigs match."), "an old link must not empty the list");

// Control: a link that still works filters and shows no note, so the checks above are not passing by accident.
const current = await render({ rsm: "rsm-priya" });
assert.ok(!/role="status"/.test(current), "a working link should show no ignored-filter note");
assert.deepEqual(selected(select(current, "rsm")), ["Priya M"]);
assert.ok(current.includes("Showing 2 of 4."), "a working RSM filter should narrow the list");
assert.ok(!current.includes(">RIG-101</strong>"), "Rahul's rigs should be filtered out");

console.log("demo rigs page test passed");
