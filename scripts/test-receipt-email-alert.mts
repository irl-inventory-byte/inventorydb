// Receipt email settings mistakes (missing SMTP_USER / SMTP_PASS, a mistyped SMTP_PORT, a refused sign-in)
// are recognised, not retried, and kept for the admin notice on the home page until an email goes out again.
// Other send errors are still retried once and never raise the notice. Runs on an in-memory store.
import assert from "node:assert/strict";
import { MemoryBackend } from "../src/lib/store/memory";
import { Store } from "../src/lib/store/store";

// Use an in-memory store for everything below (getStore() reads this before creating its own).
const backend = new MemoryBackend();
await backend.ensureTabs();
const store = new Store(backend);
(globalThis as unknown as { __store?: Store }).__store = store;

const { EmailSettingsError, isEmailSettingsError, sendReceiptEmail } = await import("../src/lib/receipt-email");
const { readEmailSettingsProblem, EMAIL_PROBLEM_KEY, setEmailAlertPoster } = await import("../src/lib/receipt-email-alert");
const { sendReceiptEmailWithRetry } = await import("../src/lib/receipt-archive");
type Options = Parameters<typeof sendReceiptEmail>[0];
type Result = Awaited<ReturnType<typeof sendReceiptEmail>>;

const options = (batchId: string): Options =>
  ({
    summary: { batchId, toId: "ravi@example.com", toName: "Ravi", items: [] },
    title: "Handover receipt",
    pdf: new Uint8Array(),
    fileName: "x.pdf",
    receiptUrl: "https://example.com/handover/receipt/" + batchId,
    totalPenalty: "Rs. 0",
  }) as unknown as Options;

// 1. The real sender refuses bad settings with an EmailSettingsError (before any connection is made).
const saved = { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, port: process.env.SMTP_PORT };
try {
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_PORT;
  await assert.rejects(sendReceiptEmail(options("b-a")), (e: Error) => e instanceof EmailSettingsError && /SMTP_USER and SMTP_PASS/.test(e.message));
  process.env.SMTP_USER = "sender@example.com";
  process.env.SMTP_PASS = "abcd efgh";
  process.env.SMTP_PORT = "58 7";
  await assert.rejects(sendReceiptEmail(options("b-a")), (e: Error) => e instanceof EmailSettingsError && /SMTP_PORT="58 7" is not a valid email port/.test(e.message));
} finally {
  for (const [k, v] of [["SMTP_USER", saved.user], ["SMTP_PASS", saved.pass], ["SMTP_PORT", saved.port]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
const eauth = Object.assign(new Error("Invalid login: 535 Username and Password not accepted"), { code: "EAUTH" });
assert.ok(isEmailSettingsError(eauth));
assert.ok(!isEmailSettingsError(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })));
assert.ok(!isEmailSettingsError("boom"));
console.log("ok   receipt email: settings mistakes recognised");

// Slack posts are captured here instead of going to Slack.
const posted: string[] = [];
setEmailAlertPoster(async (text) => {
  posted.push(text);
});
const settle = () => new Promise((r) => setTimeout(r, 20)); // posts run in the background

// 2. A settings error is tried once only, and the admin notice records it.
let calls = 0;
const settingsFail = async (): Promise<Result> => {
  calls++;
  throw new EmailSettingsError("Receipt email needs SMTP_USER and SMTP_PASS in Vercel settings.");
};
assert.equal(await readEmailSettingsProblem(), null);
await assert.rejects(sendReceiptEmailWithRetry(options("b-1"), settingsFail, 0), EmailSettingsError);
assert.equal(calls, 1, "a settings error must not be retried");
const first = await readEmailSettingsProblem();
assert.ok(first);
assert.equal(first.message, "Receipt email needs SMTP_USER and SMTP_PASS in Vercel settings.");
assert.equal(first.batchId, "b-1");
assert.ok(first.lastAt && first.since === first.lastAt);
await settle();
assert.equal(posted.length, 1, "one Slack message when the problem starts");
assert.match(posted[0], /stopped going out/);
assert.match(posted[0], /SMTP_USER and SMTP_PASS/);

// A refused sign-in is also not retried; the notice keeps when it first failed and shows the latest batch.
calls = 0;
await new Promise((r) => setTimeout(r, 1100)); // timestamps are to the second
await assert.rejects(sendReceiptEmailWithRetry(options("b-2"), async () => { calls++; throw eauth; }, 0));
assert.equal(calls, 1);
const second = await readEmailSettingsProblem();
assert.ok(second);
assert.match(second.message, /refused the SMTP_USER \/ SMTP_PASS sign-in: Invalid login/);
assert.equal(second.batchId, "b-2");
assert.equal(second.since, first.since);
assert.notEqual(second.lastAt, first.since);
await settle();
assert.equal(posted.length, 1, "no Slack message per further failed handover");
console.log("ok   receipt email: settings error not retried, admin notice stored with first and last time");

// 3. A passing failure is still retried once and doesn't touch the notice's message.
calls = 0;
await assert.rejects(
  sendReceiptEmailWithRetry(options("b-3"), async () => { calls++; throw new Error("socket hang up"); }, 0),
  /socket hang up/,
);
assert.equal(calls, 2, "a transient error is retried once");
assert.equal((await readEmailSettingsProblem())?.batchId, "b-2");

// 4. A send that found nobody to email leaves the notice; one that went out clears it.
assert.deepEqual(await sendReceiptEmailWithRetry(options("b-4"), async () => ({ sentTo: [], missing: ["Ravi"], tab: "" }), 0), { sentTo: [], missing: ["Ravi"], tab: "" });
assert.ok(await readEmailSettingsProblem());
calls = 0;
const ok = await sendReceiptEmailWithRetry(
  options("b-5"),
  async () => {
    calls++;
    if (calls === 1) throw new Error("socket hang up");
    return { sentTo: ["ravi@example.com"], missing: [], tab: "people" };
  },
  0,
);
assert.deepEqual(ok.sentTo, ["ravi@example.com"]);
assert.equal(await readEmailSettingsProblem(), null, "an email going out clears the notice");
assert.equal((await store.list("settings")).find((s) => s.key === EMAIL_PROBLEM_KEY)?.value, "");
await settle();
assert.equal(posted.length, 2, "one Slack message when emails go out again");
assert.match(posted[1], /going out again/);
await sendReceiptEmailWithRetry(options("b-6"), async () => ({ sentTo: ["ravi@example.com"], missing: [], tab: "people" }), 0);
await settle();
assert.equal(posted.length, 2, "no further message while emails keep going out");
console.log("ok   receipt email: transient errors retried; notice clears once an email goes out");

// 5. A failing or hanging Slack post never changes or holds up the send result; a new problem posts again.
setEmailAlertPoster(() => new Promise<void>(() => {})); // never answers
await new Promise((r) => setTimeout(r, 1100));
const started = Date.now();
await assert.rejects(sendReceiptEmailWithRetry(options("b-7"), settingsFail, 0), EmailSettingsError);
assert.ok(Date.now() - started < 1000, "a hanging Slack post must not hold up the save");
assert.equal((await readEmailSettingsProblem())?.batchId, "b-7");
setEmailAlertPoster(async () => {
  throw new Error("Slack is down");
});
const back = await sendReceiptEmailWithRetry(options("b-8"), async () => ({ sentTo: ["ravi@example.com"], missing: [], tab: "people" }), 0);
assert.deepEqual(back.sentTo, ["ravi@example.com"]);
await settle();
assert.equal(await readEmailSettingsProblem(), null);
setEmailAlertPoster(async (text) => {
  posted.push(text);
});
await new Promise((r) => setTimeout(r, 1100));
await assert.rejects(sendReceiptEmailWithRetry(options("b-9"), settingsFail, 0), EmailSettingsError);
await settle();
assert.equal(posted.length, 3, "a problem that comes back after emails went out is posted again");
assert.match(posted[2], /b-9/);
setEmailAlertPoster(undefined);
console.log("ok   receipt email: one Slack message when it starts and when it clears; Slack failures never affect saves");

// 6. A failing email never stops the receipt being archived: the PDF still goes to Drive and the row still
// goes to the Receipts sheet, the failure comes back as emailError, and a settings mistake still raises the notice.
{
  const { saveReceipt } = await import("../src/lib/receipt-archive");
  setEmailAlertPoster(async () => {}); // keep the notice's Slack posts away from real Slack
  type Deps = NonNullable<Parameters<typeof saveReceipt>[3]>;
  await store.appendRows("people", [
    { person_id: "p-ravi", name: "Ravi Patil", role: "fo", hub: "kadapa", linked_user: "", active: "true", mobile: "9999999999" },
    { person_id: "p-mihir", name: "Mihir Joshi", role: "fo", hub: "kadapa", linked_user: "", active: "true", mobile: "9999999998" },
  ] as never);
  await store.appendRows("items", [
    { item_id: "SD-9", item_type: "sd_card", home_hub: "kadapa", current_hub: "kadapa", status: "with_fo", current_holder: "p-ravi",
      last_event_id: "e-9", updated_at: "", attributes: "", prism_no: "P-9", brand: "SanDisk", model: "Extreme", price: "7500" },
  ] as never);
  await store.appendRows("events", [
    { event_id: "e-9", batch_id: "b-mail", item_id: "SD-9", action: "receive", from_person: "Mihir Joshi", to_person: "Ravi Patil",
      from_id: "p-mihir", to_id: "p-ravi", hub: "kadapa", from_hub: "kadapa", status_after: "with_fo",
      occurred_at: "2026-12-07T10:00:00+05:30", recorded_at: "2026-12-07T10:00:00+05:30", recorded_by: "ravi@example.com", note: "" },
  ] as never);

  const uploads: string[] = [];
  const rows: unknown[][] = [];
  const fakeGoogle = (() => ({
    drive: { files: { create: async (req: { requestBody: { name: string } }) => { uploads.push(req.requestBody.name); return { data: { id: "f1", webViewLink: "https://drive.example/f1" } }; } } },
    sheets: { spreadsheets: {
      get: async () => ({ data: { sheets: [{ properties: { title: "Receipts" } }] } }),
      batchUpdate: async () => ({}),
      values: {
        get: async () => ({ data: { values: [["Batch ID"]] } }),
        update: async () => ({}),
        append: async (req: { requestBody: { values: unknown[][] } }) => { rows.push(...req.requestBody.values); return {}; },
      },
    } },
  })) as unknown as Deps["google"];

  let sends = 0;
  const result = await saveReceipt("b-mail", "https://app.example", undefined, {
    google: fakeGoogle,
    retryPauseMs: 0,
    send: async () => { sends++; throw new EmailSettingsError("Receipt email needs SMTP_USER and SMTP_PASS in Vercel settings."); },
  });
  assert.equal(sends, 2, "both the holder's email and the hand-over copy are tried, each once (settings errors aren't retried)");
  assert.equal(uploads.length, 1, "the PDF is still uploaded to Drive");
  assert.equal(rows.length, 1, "the Receipts sheet row is still added");
  assert.equal(rows[0][0], "b-mail");
  assert.equal(result.pdfLink, "https://drive.example/f1");
  assert.deepEqual(result.emailedTo, []);
  assert.ok(result.emailError);
  assert.match(result.emailError, /Failed while emailing the receipt to the person who now holds the items: Receipt email needs SMTP_USER and SMTP_PASS/);
  assert.match(result.emailError, /Failed while emailing a copy to the person who handed the items over/);
  assert.equal((await readEmailSettingsProblem())?.batchId, "b-mail", "the admin notice still records the failure");

  // One recipient group failing doesn't skip the other, and a working email leaves emailError unset.
  let n = 0;
  const partial = await saveReceipt("b-mail", "https://app.example", undefined, {
    google: fakeGoogle,
    retryPauseMs: 0,
    send: async (o) => {
      n++;
      if (o.people) return { sentTo: ["mihir@example.com"], missing: [], tab: "people" };
      throw new Error("socket hang up");
    },
  });
  assert.equal(n, 3, "the failing send is retried once; the other still goes out");
  assert.deepEqual(partial.emailedTo, ["mihir@example.com"]);
  assert.match(partial.emailError ?? "", /^Failed while emailing the receipt to the person who now holds the items: socket hang up$/);
  assert.equal(rows.length, 2);

  const fine = await saveReceipt("b-mail", "https://app.example", undefined, {
    google: fakeGoogle,
    send: async () => ({ sentTo: ["ravi@example.com"], missing: [], tab: "people" }),
  });
  assert.equal(fine.emailError, undefined);
  assert.equal(rows.length, 3);
  console.log("ok   receipt email: a failing email still archives the receipt to Drive and Sheets, and reports the error");
  setEmailAlertPoster(undefined);
}
