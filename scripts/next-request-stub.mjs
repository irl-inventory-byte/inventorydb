// Stand-in for "next/headers" used by scripts/test-demo-rigs-access.mts: lets a test call a route handler
// outside the Next.js server with the cookies and headers it chooses (set on globalThis.__testRequest).
// Everything else (Auth.js session decoding, role checks, the store) is the app's real code.
function current() {
  const req = globalThis.__testRequest;
  if (!req) throw new Error("next-request-stub: no test request set");
  return req;
}

export async function headers() {
  return new Headers(current().headers);
}

export async function cookies() {
  const all = current().cookies;
  return {
    get: (name) => (name in all ? { name, value: all[name] } : undefined),
    getAll: () => Object.entries(all).map(([name, value]) => ({ name, value })),
    has: (name) => name in all,
    set: () => {},
    delete: () => {},
  };
}

export async function draftMode() {
  return { isEnabled: false, enable() {}, disable() {} };
}
