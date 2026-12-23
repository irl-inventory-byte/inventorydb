import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import { getStore } from "@/lib/store";
import { istDay } from "@/lib/time";
import { KIT, MODES, PAID_FROM, TRAVEL_DESK_EMAILS, TRAVEL_STAY, canEditTravelDesk, canImportTravelSheet, canUseTravelDesk, rupees, tidy } from "@/lib/travel";
import BackLink from "../../BackLink";
import Pager, { pageOf } from "../../Pager";
import { addBooking, addExpense, deleteTravelRow, importTravelSheet } from "../actions";
import styles from "../travel.module.css";

const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * TRAVEL DESK: daily log of bookings made for IFOs (trip or stay, how it was paid, the kit they carried),
 * other travel spend, and totals by where the money came from. Filter by IFO, dates and paid-from.
 */
export default async function TravelDeskPage({ searchParams }: PageProps<"/travel/log">) {
  const user = await requireRole();
  if (!canUseTravelDesk(user)) redirect("/?denied=1");
  const sp = await searchParams;

  const today = istDay(Date.now());
  const fromRaw = one(sp.from) ?? "";
  const toRaw = one(sp.to) ?? "";
  // No dates picked = every booking, including sheet rows that had no date.
  const from = DAY.test(fromRaw) ? fromRaw : "";
  const to = DAY.test(toRaw) ? toRaw : "";
  const ifoFilter = one(sp.ifo) ?? "";
  const paidFilter = one(sp.paid) ?? "";
  const saved = one(sp.saved);
  const error = one(sp.error);
  const added = Number(one(sp.added) ?? 0);
  const updated = Number(one(sp.updated) ?? 0);
  const same = Number(one(sp.same) ?? 0);

  const store = getStore();
  const [bookings, expenses, people, users] = await Promise.all([
    store.list("travel_bookings"),
    store.list("travel_expenses"),
    store.list("people"),
    store.list("users"),
  ]);

  const ifos = people
    .filter((p) => p.role === "ifo" && p.active !== "false")
    .sort((a, b) => a.name.localeCompare(b.name));
  const personName = new Map(people.map((p) => [p.person_id, p.name || p.person_id]));
  const nameOfEmail = (email: string) => {
    const u = users.find((x) => x.email.toLowerCase() === email);
    return (u?.person_id && personName.get(u.person_id)) || email.split("@")[0];
  };
  const me = (user.email ?? "").toLowerCase();
  const bookers = [...new Set([...TRAVEL_DESK_EMAILS, me])].filter(Boolean);

  // The IFO is a person from the list (new entries) or a name typed in the sheet (imported rows).
  const ifoLabel = (ifo: string) => personName.get(ifo) ?? tidy(ifo);
  const ifoKey = (ifo: string) => ifoLabel(ifo).toLowerCase();
  const ifoChoices = [
    ...new Map(
      [...ifos.map((p) => p.name || p.person_id), ...bookings.map((b) => ifoLabel(b.ifo)), ...expenses.map((e) => ifoLabel(e.ifo))]
        .filter(Boolean)
        .map((n) => [n.toLowerCase(), n] as const),
    ).entries(),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  const paidChoices = [...new Set([...PAID_FROM, ...bookings.map((b) => tidy(b.sent_through)), ...expenses.map((e) => tidy(e.sent_through))])].filter(Boolean);
  const keep = <T extends { ifo: string; sent_through: string }>(r: T, date: string) =>
    (!from || (date !== "" && date >= from)) &&
    (!to || (date !== "" && date <= to)) &&
    (!ifoFilter || ifoKey(r.ifo) === ifoFilter) &&
    (!paidFilter || tidy(r.sent_through) === paidFilter);
  // Imported rows keep the sheet's order; bookings added here follow, by date.
  const sheetRow = (id: string) => (id.startsWith("tb_sheet_r") ? Number(id.slice(10)) : Infinity);
  const shownBookings = bookings
    .filter((b) => keep(b, b.booking_date))
    .sort((a, b) => sheetRow(a.booking_id) - sheetRow(b.booking_id) || a.booking_date.localeCompare(b.booking_date) || a.recorded_at.localeCompare(b.recorded_at));
  const shownExpenses = expenses
    .filter((e) => keep(e, e.expense_date))
    .sort((a, b) => a.expense_date.localeCompare(b.expense_date) || a.recorded_at.localeCompare(b.recorded_at));

  const num = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const byPaid = new Map<string, number>(PAID_FROM.map((p) => [p, 0]));
  for (const r of [...shownBookings, ...shownExpenses]) {
    const k = tidy(r.sent_through) || "Not given";
    byPaid.set(k, (byPaid.get(k) ?? 0) + num(r.amount));
  }
  const paidCards = [...byPaid.entries()].sort((a, b) => b[1] - a[1]);
  const total = [...byPaid.values()].reduce((a, b) => a + b, 0);
  const todays = bookings.filter((b) => b.booking_date === today);
  const kitTotals = KIT.map(([k, label]) => [label, shownBookings.reduce((a, b) => a + num(b[k]), 0)] as const);
  // One page of each table goes to the browser (every row, each with a Delete form, made this page ~2.4 MB).
  // Totals above still count every row.
  const bookingsPage = pageOf(shownBookings, sp.bpage, 100);
  const expensesPage = pageOf(shownExpenses, sp.xpage, 100);
  const pageParams = Object.fromEntries(
    Object.entries(sp).filter(([k]) => !["saved", "error", "added", "updated", "same"].includes(k)),
  );
  const canEdit = canEditTravelDesk(user);
  const canDelete = () => canEdit;

  return (
    <main className={styles.page}>
      <p className={styles.muted}>
        <BackLink />
      </p>
      <div>
        <h1>Travel Desk</h1>
        <p className={styles.muted}>Daily bookings for IFO travel and stays, the kit they carried, and spend by where it was paid from.</p>
        {!canEdit && <p className={styles.muted}>View only. The travel desk team adds and changes bookings.</p>}
      </div>

      {saved === "booking" && <p className={styles.ok}>Booking saved.</p>}
      {saved === "expense" && <p className={styles.ok}>Expense saved.</p>}
      {saved === "deleted" && <p className={styles.ok}>Deleted.</p>}
      {saved === "import" && (
        <p className={styles.ok}>
          From the sheet: {added} new, {updated} updated, {same} unchanged.
        </p>
      )}
      {error && <p className={styles.error}>{error}</p>}

      <form className={`${styles.box} ${styles.form}`} method="get">
        <label>
          IFO
          <select name="ifo" defaultValue={ifoFilter}>
            <option value="">All IFOs</option>
            {ifoChoices.map(([k, n]) => (
              <option key={k} value={k}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          Paid from
          <select name="paid" defaultValue={paidFilter}>
            <option value="">All</option>
            {paidChoices.map((p) => <option key={p}>{p}</option>)}
          </select>
        </label>
        <label>
          From date
          <input type="date" name="from" defaultValue={from} />
        </label>
        <label>
          To date
          <input type="date" name="to" defaultValue={to} />
        </label>
        <div>
          <button type="submit">Show</button>
        </div>
      </form>

      <section className={styles.cards}>
        <div className={`${styles.card} ${styles.cardMain}`}>
          <span>Total spend</span>
          <strong>{rupees(total)}</strong>
          <small>{shownBookings.length} bookings · {shownExpenses.length} other expenses</small>
        </div>
        {paidCards.map(([p, amt]) => (
          <div key={p} className={styles.card}>
            <span>{p}</span>
            <strong>{rupees(amt)}</strong>
          </div>
        ))}
        <div className={styles.card}>
          <span>Booked today</span>
          <strong>{todays.length}</strong>
          <small>{rupees(todays.reduce((a, b) => a + num(b.amount), 0))}</small>
        </div>
      </section>

      <section className={styles.cards}>
        {kitTotals.map(([label, n]) => (
          <div key={label} className={styles.card}>
            <span>{label} carried</span>
            <strong>{n}</strong>
          </div>
        ))}
      </section>

      {canEdit && (<>
      <details className={styles.box} open={bookings.length === 0 || saved === "booking"}>
        <summary>+ Add today&apos;s booking</summary>
        <form action={addBooking} className={styles.form}>
          <label>
            Date
            <input type="date" name="booking_date" defaultValue={today} required />
          </label>
          <label>
            Booking done by
            <select name="booked_by" defaultValue={bookers.includes(me) ? me : bookers[0]}>
              {bookers.map((e) => <option key={e} value={e}>{nameOfEmail(e)}</option>)}
            </select>
          </label>
          <label>
            IFO
            <select name="ifo" required defaultValue="">
              <option value="">Pick the IFO</option>
              {ifos.map((p) => (
                <option key={p.person_id} value={p.person_id}>{p.name || p.person_id}</option>
              ))}
            </select>
          </label>
          <label>
            From
            <input name="from_place" required maxLength={120} placeholder="City / place" />
          </label>
          <label>
            To
            <input name="to_place" required maxLength={120} placeholder="City / place" />
          </label>
          <label>
            Travel / Stay
            <select name="travel_stay">{TRAVEL_STAY.map((v) => <option key={v}>{v}</option>)}</select>
          </label>
          <label>
            Flight / Cab
            <select name="mode">{MODES.map((v) => <option key={v}>{v}</option>)}</select>
          </label>
          <label>
            Amount (₹)
            <input type="number" name="amount" min={0} step="0.01" required />
          </label>
          <label>
            Sent through
            <select name="sent_through">{PAID_FROM.map((v) => <option key={v}>{v}</option>)}</select>
          </label>
          <label>
            Baggage add-on
            <select name="baggage_addon" defaultValue="No"><option>No</option><option>Yes</option></select>
          </label>
          <p className={styles.kitHead}>Kit carried (how many)</p>
          {KIT.map(([k, label]) => (
            <label key={k}>
              {label}
              <input type="number" name={k} min={0} step={1} placeholder="0" />
            </label>
          ))}
          <label className={styles.wide}>
            Note (optional)
            <input name="note" maxLength={500} placeholder="PNR, hotel name, anything useful" />
          </label>
          <div>
            <button type="submit">Save booking</button>
          </div>
        </form>
      </details>

      <details className={styles.box} open={saved === "expense"}>
        <summary>+ Add other expense</summary>
        <p className={styles.muted}>Spend that isn&apos;t a booking, such as a wallet top-up or an extra charge. It counts in the totals above.</p>
        <form action={addExpense} className={styles.form}>
          <label>
            Date
            <input type="date" name="expense_date" defaultValue={today} required />
          </label>
          <label>
            Paid from
            <select name="sent_through">{PAID_FROM.map((v) => <option key={v}>{v}</option>)}</select>
          </label>
          <label>
            Amount (₹)
            <input type="number" name="amount" min={0} step="0.01" required />
          </label>
          <label>
            IFO (optional)
            <select name="ifo" defaultValue="">
              <option value="">—</option>
              {ifos.map((p) => (
                <option key={p.person_id} value={p.person_id}>{p.name || p.person_id}</option>
              ))}
            </select>
          </label>
          <label className={styles.wide}>
            What for
            <input name="note" required maxLength={500} />
          </label>
          <div>
            <button type="submit">Save expense</button>
          </div>
        </form>
      </details>

      <details className={styles.box} open={saved === "import"}>
        <summary>Import from the Travel Desk sheet</summary>
        <p className={styles.muted}>
          {canImportTravelSheet(user) ? "Upload the whole Travel Desk workbook as an Excel file (its Travel Log tab is read), or in" : "In"} the Google Sheet
          select everything from the SL NO header row down (columns SL NO to ANDROID), copy, and paste it here.
          Importing again later adds new rows and updates rows that were edited in the sheet.
        </p>
        <form action={importTravelSheet} className={styles.form}>
          {canImportTravelSheet(user) && (
            <label className={styles.wide}>
              Excel file (.xlsx)
              <input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />
            </label>
          )}
          <label className={styles.wide}>
            {canImportTravelSheet(user) ? "Or paste sheet rows" : "Sheet rows"}
            <textarea name="sheet" rows={8} className={styles.paste} />
          </label>
          <div>
            <button type="submit">Import bookings</button>
          </div>
        </form>
      </details>
      </>)}

      <h2 id="bookings">Bookings ({shownBookings.length})</h2>
      <Pager path="/travel/log" params={pageParams} param="bpage" anchor="bookings" page={bookingsPage.page} pages={bookingsPage.pages} start={bookingsPage.start} shown={bookingsPage.rows.length} total={bookingsPage.total} />
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>SL No</th>
              <th>Date</th>
              <th>Booking done by</th>
              <th>From</th>
              <th>To</th>
              <th>Travel / Stay</th>
              <th>Flight / Cab</th>
              <th className={styles.num}>Amount</th>
              <th>Sent through</th>
              <th>IFO</th>
              <th>Baggage add-on</th>
              {KIT.map(([k, label]) => <th key={k} className={styles.num}>{label}</th>)}
              <th>Note</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shownBookings.length === 0 && (
              <tr>
                <td colSpan={19} className={styles.muted}>No bookings for these filters.</td>
              </tr>
            )}
            {bookingsPage.rows.map((b, i) => (
              <tr key={b.booking_id}>
                <td>{bookingsPage.start + i + 1}</td>
                <td>{b.booking_date || "—"}</td>
                <td>{b.booked_by.includes("@") ? nameOfEmail(b.booked_by) : b.booked_by || "—"}</td>
                <td>{b.from_place}</td>
                <td>{b.to_place}</td>
                <td>{b.travel_stay}</td>
                <td>{b.mode}</td>
                <td className={styles.num}>{rupees(b.amount)}</td>
                <td>{b.sent_through}</td>
                <td>{ifoLabel(b.ifo)}</td>
                <td><Baggage v={b.baggage_addon} /></td>
                {KIT.map(([k]) => <td key={k} className={styles.num}>{b[k] || "—"}</td>)}
                <td>{b.note}</td>
                <td>
                  {canDelete() && (
                    <form action={deleteTravelRow}>
                      <input type="hidden" name="kind" value="booking" />
                      <input type="hidden" name="id" value={b.booking_id} />
                      <button type="submit" className={styles.linkBtn}>Delete</button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 id="expenses">Other expenses ({shownExpenses.length})</h2>
      <Pager path="/travel/log" params={pageParams} param="xpage" anchor="expenses" page={expensesPage.page} pages={expensesPage.pages} start={expensesPage.start} shown={expensesPage.rows.length} total={expensesPage.total} />
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>SL No</th>
              <th>Date</th>
              <th>Paid from</th>
              <th className={styles.num}>Amount</th>
              <th>IFO</th>
              <th>What for</th>
              <th>Added by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shownExpenses.length === 0 && (
              <tr>
                <td colSpan={8} className={styles.muted}>No other expenses for these filters.</td>
              </tr>
            )}
            {expensesPage.rows.map((e, i) => (
              <tr key={e.expense_id}>
                <td>{expensesPage.start + i + 1}</td>
                <td>{e.expense_date}</td>
                <td>{e.sent_through}</td>
                <td className={styles.num}>{rupees(e.amount)}</td>
                <td>{e.ifo ? ifoLabel(e.ifo) : "—"}</td>
                <td>{e.note}</td>
                <td>{e.recorded_by_name || e.recorded_by}</td>
                <td>
                  {canDelete() && (
                    <form action={deleteTravelRow}>
                      <input type="hidden" name="kind" value="expense" />
                      <input type="hidden" name="id" value={e.expense_id} />
                      <button type="submit" className={styles.linkBtn}>Delete</button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

/** Baggage add-on: plain text, or a sheet link written as [label](https://...) shown as a link. */
function Baggage({ v }: { v: string }) {
  const m = v.match(/^\[([^\]]*)\]\((https:\/\/[^)\s]+)\)$/);
  if (m) return <a href={m[2]} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "underline" }}>{m[1] || "link"}</a>;
  return <>{v || "—"}</>;
}
