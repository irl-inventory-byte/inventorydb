"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requireRole } from "@/lib/authz";
import { displayName } from "@/lib/actors";
import { getStore } from "@/lib/store";
import type { TravelBooking } from "@/lib/schema";
import { istTimestamp } from "@/lib/time";
import { readXlsx } from "@/lib/xlsx-read";
import { KIT, MODES, PAID_FROM, TRAVEL_DESK_EMAILS, TRAVEL_STAY, canEditTravelDesk, canImportTravelSheet, canUseTravelDesk, parseTravelSheet, sheetBookingId, travelLogText } from "@/lib/travel";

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
  if (!canEditTravelDesk(user)) redirect(`/travel?error=${encodeURIComponent("Admins can view the Travel Desk; only the travel desk team can change it.")}`);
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
  redirect("/travel/log?saved=booking");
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
  redirect("/travel/log?saved=expense");
}

/** Remove a booking or expense entered by mistake (travel desk team only). */
export async function deleteTravelRow(fd: FormData) {
  await travelUser();
  const kind = field(fd, "kind") === "expense" ? "travel_expenses" : "travel_bookings";
  const id = field(fd, "id").trim();
  if (!id) redirect("/travel/log");
  const store = getStore();
  const rows = (await store.list(kind)) as unknown as { recorded_by: string; booking_id?: string; expense_id?: string }[];
  const row = rows.find((r) => (r.booking_id ?? r.expense_id) === id);
  if (!row) redirect("/travel/log");
  await store.deleteRow(kind, id);
  redirect("/travel/log?saved=deleted");
}

/**
 * Add bookings pasted from the Travel Desk sheet (see parseTravelSheet). Each booking is keyed by its row
 * in the sheet, so pasting the sheet again adds new rows, updates edited ones and leaves the rest alone.
 */
export async function importTravelSheet(fd: FormData) {
  const user = await travelUser();
  // Either an uploaded Excel copy of the sheet (its Travel Log tab) or rows pasted from Google Sheets.
  const file = fd.get("file");
  let text = field(fd, "sheet");
  if (file instanceof File && file.size > 0) {
    if (!canImportTravelSheet(user)) fail("Only Mihir Joshi can upload the Excel file. Paste the sheet rows instead.");
    let fromFile: string | null = null;
    try {
      fromFile = travelLogText(readXlsx(Buffer.from(await file.arrayBuffer())));
    } catch {
      fail("That file could not be read. Upload the sheet saved as Excel (.xlsx).");
    }
    if (!fromFile) fail("No Travel Log tab (with the SL NO, Date, Booking Done By header row) found in that file.");
    text = fromFile!;
  }
  if (!text.trim()) fail("Upload the Excel file or paste the sheet rows first.");
  const parsed = parseTravelSheet(text);
  if (!parsed) fail("Include the header row (SL NO, Date, Booking Done By …) when you copy from the sheet.");
  if (!parsed!.length) fail("No booking rows found under the header row.");
  const { store, email, name } = await whoAmI(user);
  const have = new Map((await store.list("travel_bookings")).map((b) => [b.booking_id, b]));
  const now = istTimestamp();
  const rows: TravelBooking[] = [];
  let added = 0;
  let updated = 0;
  for (const { row, ...b } of parsed!) {
    const id = sheetBookingId(row);
    const old = have.get(id);
    // An Excel file gives a linked cell's text only ("79"); keep the link saved from an earlier paste ("[79](https://…)").
    if (old) {
      for (const k of Object.keys(b) as (keyof typeof b)[]) {
        const link = /^\[(.*)\]\((https?:[^)]+)\)$/.exec(old[k] ?? "");
        if (link && link[1] === b[k]) b[k] = old[k];
      }
    }
    if (old && (Object.keys(b) as (keyof typeof b)[]).every((k) => old[k] === b[k])) continue;
    if (old) updated++;
    else added++;
    rows.push({ booking_id: id, ...b, note: old?.note ?? "", recorded_at: now, recorded_by: email, recorded_by_name: name });
  }
  if (rows.length) await store.upsert("travel_bookings", rows);
  redirect(`/travel?saved=import&added=${added}&updated=${updated}&same=${parsed!.length - rows.length}`);
}
