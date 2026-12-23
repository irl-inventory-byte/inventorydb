import { requireRole } from "@/lib/authz";
import { KINDS, ROLE_FILTERS, filterMmt, isKind, isPay, withRoles, kindOf, payOf, sectorOf, sectorTable } from "@/lib/mmt";
import { readMmtSheet } from "@/lib/mmt-sheet";
import { getStore } from "@/lib/store";
import { canUseTravelDesk } from "@/lib/travel";
import { buildXlsx } from "@/lib/xlsx";

const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const PAY_LABEL = { wallet: "MMT Wallet", card: "Card", other: "Other" } as const;

/** Travel Desk → Excel of the chosen dates (and booking desk person): the City / Sector table and every booking. */
export async function GET(request: Request) {
  const user = await requireRole();
  if (!canUseTravelDesk(user)) return new Response("Only the travel desk and admins can download this.", { status: 403 });
  const sp = new URL(request.url).searchParams;
  const sheet = await readMmtSheet();
  if (!sheet.rows.length) return new Response(`The MMT Bookings sheet could not be read. ${sheet.error ?? ""}`.trim(), { status: 502 });
  const dates = sheet.rows.map((r) => r.date).sort();
  let from = DAY.test(sp.get("from") ?? "") ? sp.get("from")! : dates.at(-1)!;
  let to = DAY.test(sp.get("to") ?? "") ? sp.get("to")! : from;
  if (from > to) [from, to] = [to, from];
  const role = ROLE_FILTERS.some(([k]) => k === sp.get("role")) ? sp.get("role")! : "";
  const rows = withRoles(sheet.rows, await getStore().list("people"));
  const mode = isKind(sp.get("mode") ?? "") ? sp.get("mode")! : "";
  const pay = isPay(sp.get("pay") ?? "") ? sp.get("pay")! : "";
  const list = filterMmt(rows, from, to, sp.get("by") ?? "", role, mode, pay, sp.get("city") ?? "");
  const table = sectorTable(list);
  const line = (l: (typeof table.lines)[number]) => [
    l.sector,
    ...KINDS.map(([k]) => ({ rupees: l.byKind[k] })),
    { rupees: l.total },
    l.entries,
    { rupees: l.byPay.wallet },
    { rupees: l.byPay.card },
    { rupees: l.byPay.other },
  ];
  const file = buildXlsx([
    {
      name: "City - Sector",
      header: ["City / Sector", ...KINDS.map(([, l]) => l), "Total spend", "Entries", "MMT Wallet", "Card", "Other"],
      rows: [...table.lines.map(line), line(table.total)],
    },
    {
      name: "Bookings",
      header: ["SL No", "Date", "Booking done by", "From", "To", "Travel / Stay", "Type (as in sheet)", "Expense type", "City / Sector", "Amount", "Sent through", "Payment method", "IFO", "Role"],
      rows: list.map((r) => [
        r.sl,
        r.date,
        r.by,
        r.from,
        r.to,
        r.ts,
        r.mode,
        KINDS.find(([k]) => k === kindOf(r))![1],
        sectorOf(r),
        { rupees: r.amount },
        r.paid,
        PAY_LABEL[payOf(r.paid)],
        r.ifo,
        r.roles.map((x) => x.toUpperCase()).join(", "),
      ]),
    },
  ]);
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="Travel-expense-${from}${from === to ? "" : `-to-${to}`}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
