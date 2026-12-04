"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/authz";
import { displayName } from "@/lib/actors";
import { getStore } from "@/lib/store";
import type { TravelBooking } from "@/lib/schema";
import { istTimestamp } from "@/lib/time";
import { createHash } from "node:crypto";
import { KIT, MODES, PAID_FROM, TRAVEL_DESK_EMAILS, TRAVEL_STAY, canUseTravelDesk, parseTravelSheet } from "@/lib/travel";

const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, "Pick a date.");
const place = z.string().trim().min(1).max(120);
const amount = z.coerce.number().min(0, "Amount can't be negative.").max(10_000_000);
const count = z.union([z.literal(""), z.coerce.number().int().min(0).max(9999)]);

const Booking = z.object({
  booking_date: day,
  booked_by: z.string().trim().toLowerCase(),
  from_place: place,
  to_place: place,
  travel_stay: z.enum(TRAVEL_STAY),
  mode: z.enum(MODES),
  amount,
  sent_through: z.enum(PAID_FROM),
  ifo: z.string().trim().min(1, "Pick the IFO."),
  baggage_addon: z.enum(["Yes", "No"]),
  note: z.string().trim().max(500),
  ...Object.fromEntries(KIT.map(([k]) => [k, count])),
});

const Expense = z.object({
  expense_date: day,
  sent_through: z.enum(PAID_FROM),
  amount,
  ifo: z.string().trim(),
  note: z.string().trim().min(1, "Say what the expense was for.").max(500),
});

async function travelUser() {
  const user = await requireRole();
  if (!canUseTravelDesk(user)) redirect("/?denied=1");
  return user;
}

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "");
const fail = (msg: string) => redirect(`/travel?error=${encodeURIComponent(msg)}`);

async function whoAmI(user: { email?: string | null; personId?: string; name?: string | null }) {
  const store = getStore();
  const people = await store.list("people");
  const email = (user.email ?? "").toLowerCase();
  return { store, people, email, name: displayName(people, user.personId ?? "") || user.name || email };
}

export async function addBooking(fd: FormData) {
  const user = await travelUser();
  const keys = ["booking_date", "booked_by", "from_place", "to_place", "travel_stay", "mode", "amount", "sent_through", "ifo", "baggage_addon", "note", ...KIT.map(([k]) => k)];
  const parsed = Booking.safeParse(Object.fromEntries(keys.map((k) => [k, field(fd, k)])));
  if (!parsed.success) fail(parsed.error.issues[0]?.message ?? "Check the booking details.");
  const b = parsed.data!;

  const { store, people, email, name } = await whoAmI(user);
  // Booked by: one of the travel desk, or the person saving it.
  if (b.booked_by !== email && !TRAVEL_DESK_EMAILS.includes(b.booked_by)) fail("Pick who made the booking.");
  if (!people.some((p) => p.person_id === b.ifo && p.role === "ifo")) fail("Pick an IFO from the list.");

  const row = {
    booking_id: `tb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    booking_date: b.booking_date,
    booked_by: b.booked_by,
    from_place: b.from_place,
    to_place: b.to_place,
    travel_stay: b.travel_stay,
    mode: b.mode,
    amount: String(b.amount),
    sent_through: b.sent_through,
    ifo: b.ifo,
    baggage_addon: b.baggage_addon,
    note: b.note,
    ...Object.fromEntries(KIT.map(([k]) => [k, String((b as Record<string, unknown>)[k] ?? "")])),
    recorded_at: istTimestamp(),
    recorded_by: email,
    recorded_by_name: name,
  } as TravelBooking;
  await store.appendRows("travel_bookings", [row]);
  redirect("/travel?saved=booking");
}

export async function addExpense(fd: FormData) {
  const user = await travelUser();
  const parsed = Expense.safeParse(Object.fromEntries(["expense_date", "sent_through", "amount", "ifo", "note"].map((k) => [k, field(fd, k)])));
  if (!parsed.success) fail(parsed.error.issues[0]?.message ?? "Check the expense details.");
  const e = parsed.data!;
  const { store, people, email, name } = await whoAmI(user);
  if (e.ifo && !people.some((p) => p.person_id === e.ifo && p.role === "ifo")) fail("Pick an IFO from the list.");
  await store.appendRows("travel_expenses", [
    {
      expense_id: `te_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      expense_date: e.expense_date,
      sent_through: e.sent_through,
      amount: String(e.amount),
      ifo: e.ifo,
      note: e.note,
      recorded_at: istTimestamp(),
      recorded_by: email,
      recorded_by_name: name,
    },
  ]);
  redirect("/travel?saved=expense");
}

/** Remove a booking or expense entered by mistake: admins, or whoever entered it. */
export async function deleteTravelRow(fd: FormData) {
  const user = await travelUser();
  const kind = field(fd, "kind") === "expense" ? "travel_expenses" : "travel_bookings";
  const id = field(fd, "id").trim();
  if (!id) redirect("/travel");
  const store = getStore();
  const rows = (await store.list(kind)) as unknown as { recorded_by: string; booking_id?: string; expense_id?: string }[];
  const row = rows.find((r) => (r.booking_id ?? r.expense_id) === id);
  if (!row) redirect("/travel");
  if (user.role !== "admin" && row!.recorded_by !== (user.email ?? "").toLowerCase()) fail("Only an admin or the person who entered it can delete it.");
  await store.deleteRow(kind, id);
  redirect("/travel?saved=deleted");
}

/**
 * Add bookings pasted from the Travel Desk sheet (see parseTravelSheet). Each row gets an id from its line
 * and contents, so pasting the same sheet again only adds the rows that are new.
 */
export async function importTravelSheet(fd: FormData) {
  const user = await travelUser();
  const text = field(fd, "sheet");
  if (!text.trim()) fail("Paste the sheet rows first.");
  const parsed = parseTravelSheet(text);
  if (!parsed.length) fail("No booking rows found. Copy the sheet's rows (with tabs between columns) and paste them.");
  const { store, email, name } = await whoAmI(user);
  const have = new Set((await store.list("travel_bookings")).map((b) => b.booking_id));
  const now = istTimestamp();
  const rows: TravelBooking[] = [];
  for (const { line, ...b } of parsed) {
    const id = `tb_sheet_${createHash("sha1").update(JSON.stringify([line, b])).digest("hex").slice(0, 16)}`;
    if (have.has(id)) continue;
    have.add(id);
    rows.push({ booking_id: id, ...b, note: "", recorded_at: now, recorded_by: email, recorded_by_name: name });
  }
  if (rows.length) await store.appendRows("travel_bookings", rows);
  redirect(`/travel?saved=import&added=${rows.length}&skipped=${parsed.length - rows.length}`);
}
