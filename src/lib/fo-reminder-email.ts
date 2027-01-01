import { OPS_INCHARGES } from "./ops-incharges";
import { createSmtpTransport, escapeHtml } from "./receipt-email";
import { istDay, istTimestamp } from "./time";

export type Visit = {
  booking_id: string; fo_name: string; created_by_name: string;
  report_at: string; hub: string; location: string;
};
type Login = { email: string; name: string | null };
const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
const clean = (text: string) => text.replace(/[\r\n\t]+/g, " ").trim().slice(0, 180);

// Uploads store the uploader's login in created_by, NOT the assigned IC.
// Resolve only exact names/approved aliases with an active IC or admin login.
export function opsDirectory(logins: Login[]) {
  const byName = new Map<string, Set<string>>();
  for (const login of logins) {
    const email = login.email.trim().toLowerCase();
    if (email.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) continue;
    const names = [login.name, email];
    for (const ic of OPS_INCHARGES) {
      if (normalize(ic.email) === email) names.push(ic.name, ic.alias);
    }
    for (const name of names) {
      if (!name?.trim()) continue;
      const key = normalize(name);
      const addresses = byName.get(key) ?? new Set<string>();
      addresses.add(email);
      byName.set(key, addresses);
    }
  }
  return (assignment: string) => {
    const recipients = new Set<string>();
    for (const name of assignment.split(",")) {
      const matches = byName.get(normalize(name));
      if (matches?.size !== 1) return [];
      for (const address of matches) recipients.add(address);
    }
    return [...recipients];
  };
}

const clock = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });
const date = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" });

export function reminderEmail(visit: Visit, recipients: string[], now: Date, origin: string) {
  const scheduled = Date.parse(visit.report_at);
  const from = istDay(scheduled);
  const at = clock.format(scheduled);
  const fo = clean(visit.fo_name);
  const name = clean(visit.created_by_name);
  const greeting = recipients.length === 1 && !name.includes("@") && !name.includes(",")
    ? `Hi ${name.split(/\s+/)[0]},` : "Hi team,";
  const place = clean(visit.location);
  const summary = `${fo} was scheduled to report${place ? ` in ${place}` : ""} at ${at} IST on ${date.format(scheduled)}. It’s now ${clock.format(now)}, and the visit is still marked Not reported with no reason recorded.`;
  const link = new URL("/qc-tracker", origin);
  if (link.protocol !== "https:" || link.username || link.password) throw new Error("Invalid published app URL");
  // Narrow to the scheduled minute without putting names in request logs.
  const minute = istTimestamp(new Date(scheduled)).slice(11,16);
  link.search = new URLSearchParams({view:"fo", from, to:from, hub:visit.hub, tfrom:minute, tto:minute}).toString();
  link.hash = "fo-visits";
  const instructions = `Find ${fo}’s visit and select Add reason. Check your entry before selecting Save reason, as you can’t edit it afterward.`;
  return {
    ...(recipients.length === 1 ? {to: recipients[0]} : {bcc: recipients}),
    subject: `Please add a reason: ${fo} hasn’t reported for the ${at} visit`,
    text: `${greeting}\n\n${summary}\n\nOpen FO Analytics: ${link.href}\n${instructions}\n\nThank you,\nIRL Inventory Team`,
    html: `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(summary)}</p>
      <p><a href="${escapeHtml(link.href)}">Open FO Analytics</a>. ${escapeHtml(instructions)}</p>
      <p>Thank you,<br>IRL Inventory Team</p>`,
  };
}

export type ReminderMail = ReturnType<typeof reminderEmail>;

export async function sendReminder(message: ReminderMail) {
  const result = await createSmtpTransport().sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    ...message,
  });
  if (result.rejected?.length) console.error({event:"fo_reminder_partial_delivery", rejected:result.rejected.length});
}
