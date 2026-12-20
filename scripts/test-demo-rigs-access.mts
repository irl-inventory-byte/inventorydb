import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { encode } from "@auth/core/jwt";
import { readXlsx } from "../src/lib/xlsx-read";
import type { AppUser, Item, Person, Role } from "../src/lib/schema";

// Demo rigs Excel (/api/demo-rigs) is for Admin and ticked demo rig managers only: every RSM's rigs are in it.
// Calls the real route handler with real Auth.js session cookies (minted the same way as for browser test
// logins) and the real users / People rows, so a change to the route's order of checks, to how the login's
// role and linked person are read, or to the manager tick that lets an RSM, an IM or an unticked internal
// login download it fails here. Only "next/headers" is replaced (scripts/next-request-stub.mjs): outside the
// Next.js server it has no request to read cookies and headers from.
process.env.STORE = "memory";
process.env.AUTH_SECRET = "test-demo-rigs-access-secret-not-used-anywhere-else";
delete process.env.AUTH_URL;
delete process.env.NEXTAUTH_URL;

const stub = new URL("./next-request-stub.mjs", import.meta.url).href;
// registerHooks is in Node 22.15+ (the app runs on 24); this project's Node types predate it.
type Resolve = (specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers" || specifier === "next/headers.js") return { url: stub, shortCircuit: true };
    return next(specifier, context);
  },
});

const COOKIE = "__Secure-authjs.session-token"; // https, as on the dev and published URLs
const testRequest = { headers: {} as Record<string, string>, cookies: {} as Record<string, string> };
(globalThis as { __testRequest?: typeof testRequest }).__testRequest = testRequest;

const { getStore } = await import("../src/lib/store");
const { GET } = await import("../src/app/api/demo-rigs/route");

const store = getStore();
await store.init();

const person = (id: string, role: Role, email: string, manager = ""): Person =>
  ({ person_id: id, name: id, role, hub: "bangalore", linked_user: email, active: "true", mobile: "9999999999", demo_rig_manager: manager }) as Person;
const user = (email: string, role: Role, person_id = ""): AppUser =>
  ({ email, role, person_id, active: "true", secondary_role: "" }) as AppUser;

await store.upsert("hubs", [{ hub_id: "bangalore", name: "Bangalore", city: "Bangalore", is_central: "", active: "true" }]);
await store.upsert("people", [
  person("varun", "internal", "varun@example.com", "true"), // ticked demo rig manager
  person("ravi", "internal", "ravi@example.com"), // internal team, not ticked
  person("im-blr", "im", "im@example.com"),
  person("rsm-rahul", "rsm", "rahul@example.com"),
]);
await store.upsert("users", [
  user("admin@example.com", "admin"),
  user("varun@example.com", "internal", "varun"),
  user("ravi@example.com", "internal", "ravi"),
  user("im@example.com", "im", "im-blr"),
  user("rahul@example.com", "rsm", "rsm-rahul"),
]);
const rig: Item = {
  item_id: "RIG-101",
  item_type: "rig",
  home_hub: "bangalore",
  current_hub: "bangalore",
  status: "with_rsm",
  current_holder: "rsm-rahul",
  last_event_id: "",
  updated_at: "2026-12-01T10:00:00+05:30",
  attributes: "",
  prism_no: "",
  brand: "DJI",
  model: "Mini 4",
  price: "",
};
await store.upsert("items", [rig]);

/** A session cookie for this login, with what sign-in would have saved in it (see auth.ts jwt callback). */
async function sessionFor(email: string): Promise<string> {
  const row = (await store.list("users")).find((u) => u.email === email)!;
  return encode({
    secret: process.env.AUTH_SECRET!,
    salt: COOKIE,
    token: { name: email, email, sub: email, role: row.role, roleRaw: row.role, personId: row.person_id },
  });
}

/** Calls GET /api/demo-rigs as this login (or signed out); a redirect comes back as its target. */
async function download(email: string | null, extraCookies: Record<string, string> = {}) {
  testRequest.headers = { host: "inventory.example.com", "x-forwarded-proto": "https" };
  testRequest.cookies = { ...extraCookies, ...(email ? { [COOKIE]: await sessionFor(email) } : {}) };
  testRequest.headers.cookie = Object.entries(testRequest.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  try {
    const res = await GET(new Request("https://inventory.example.com/api/demo-rigs"));
    return { status: res.status, type: res.headers.get("content-type") ?? "", body: Buffer.from(await res.arrayBuffer()) };
  } catch (err) {
    const digest = String((err as { digest?: string }).digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) return { status: 307, type: "", body: Buffer.from(digest.split(";")[2] ?? "") };
    throw err;
  }
}

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

async function expectWorkbook(who: string, email: string) {
  const res = await download(email);
  assert.equal(res.status, 200, `${who} should get the workbook`);
  assert.equal(res.type, XLSX, `${who} should get an Excel file`);
  const text = JSON.stringify(readXlsx(res.body));
  assert.ok(text.includes("RIG-101"), `${who}'s workbook should list the demo rig`);
}

async function expectRefused(who: string, email: string | null, extraCookies?: Record<string, string>) {
  const res = await download(email, extraCookies);
  assert.notEqual(res.status, 200, `${who} must not get the workbook`);
  assert.notEqual(res.type, XLSX, `${who} must not get an Excel file`);
  assert.ok(!res.body.toString("latin1").includes("RIG-101"), `${who} must not see any rig`);
  return res;
}

// Allowed: Admin and the ticked demo rig manager.
await expectWorkbook("Admin", "admin@example.com");
await expectWorkbook("Ticked demo rig manager", "varun@example.com");

// Refused with 403: RSM, IM and an internal login whose person is not ticked.
for (const [who, email] of [
  ["RSM", "rahul@example.com"],
  ["IM", "im@example.com"],
  ["Unticked internal login", "ravi@example.com"],
] as const) {
  const res = await expectRefused(who, email);
  assert.equal(res.status, 403, `${who} should get 403`);
}

// Signed out: sent to the login page, never the file.
assert.equal((await expectRefused("Signed-out visitor", null)).body.toString(), "/login");

// Choosing a role the login does not have (role cookie) changes nothing.
assert.equal((await expectRefused("RSM picking admin", "rahul@example.com", { active_role: "admin" })).status, 403);

// The tick is read live: untick Varun and his next download is refused, without signing out.
await store.upsert("people", [person("varun", "internal", "varun@example.com", "")]);
await new Promise((r) => setTimeout(r, 0));
assert.equal((await expectRefused("Manager after unticking", "varun@example.com")).status, 403);
// Tick Ravi and he can download.
await store.upsert("people", [person("ravi", "internal", "ravi@example.com", "true")]);
await expectWorkbook("Internal login after ticking", "ravi@example.com");

// A deactivated manager is no longer a manager.
await store.upsert("people", [{ ...person("ravi", "internal", "ravi@example.com", "true"), active: "false" }]);
assert.equal((await expectRefused("Deactivated manager", "ravi@example.com")).status, 403);

console.log("demo rigs access test passed");
