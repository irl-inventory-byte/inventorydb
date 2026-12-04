import styles from "./travel.module.css";
type Role = string;

/**
 * TRAVEL DESK: bookings for IFO trips and stays, the kit they carry, and travel spend by where it was paid
 * from. Open to admins and the internal team, plus the travel-desk logins below whatever their role.
 */
const TRAVEL_ROLES: Role[] = ["admin", "internal"];

/** The people who make bookings. They always get the Travel Desk, and are the "Booking done by" choices. */
const TRAVEL_DESK_EMAILS = [
  "ahonnappakudarikotagi@ailabs.instawork.com",
  "as@ailabs.instawork.com",
  "mjoshi@ailabs.instawork.com",
  "vd@ailabs.instawork.com",
];

function canUseTravelDesk(user: { role: Role; email?: string | null }): boolean {
  return TRAVEL_ROLES.includes(user.role) || TRAVEL_DESK_EMAILS.includes(String(user.email ?? "").trim().toLowerCase());
}

/** Where money for travel is paid from. */
const PAID_FROM = ["MMT Wallet", "Airbnb", "Sid Credit Card"] as const;
const TRAVEL_STAY = ["Travel", "Stay"] as const;
const MODES = ["Flight", "Cab", "Train", "Bus", "Hotel", "Airbnb", "Other"] as const;

/** The kit columns of a booking: [column, label]. Each holds a count. */
const KIT: [kit: "sd_card" | "rigs" | "power_bank" | "ethernet" | "apple_adapter" | "android", label: string][] = [
  ["sd_card", "SD card"],
  ["rigs", "Rigs"],
  ["power_bank", "Power bank"],
  ["ethernet", "Ethernet"],
  ["apple_adapter", "Apple adapter"],
  ["android", "Android"],
];

function rupees(v: string | number): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}


const today = "2026-12-04";
const from = "2026-12-01", to = today, ifoFilter = "", paidFilter = "", saved = "", error = "";
const ifos = [
  { person_id: "p1", name: "Ravi Kumar" }, { person_id: "p2", name: "Sneha Patil" }, { person_id: "p3", name: "Arjun Mehta" },
];
const personName = new Map(ifos.map((p) => [p.person_id, p.name]));
const names: Record<string, string> = {
  "ahonnappakudarikotagi@ailabs.instawork.com": "Ahonnappa K", "as@ailabs.instawork.com": "AS",
  "mjoshi@ailabs.instawork.com": "M Joshi", "vd@ailabs.instawork.com": "VD",
};
const nameOfEmail = (e: string) => names[e] ?? e.split("@")[0];
const me = "mjoshi@ailabs.instawork.com";
const bookers = TRAVEL_DESK_EMAILS;
const B = (id: string, d: string, by: string, f: string, t: string, ts: string, m: string, amt: string, st: string, ifo: string, bag: string, kit: string[], note = "") => ({
  booking_id: id, booking_date: d, booked_by: by, from_place: f, to_place: t, travel_stay: ts, mode: m, amount: amt, sent_through: st, ifo, baggage_addon: bag,
  sd_card: kit[0], rigs: kit[1], power_bank: kit[2], ethernet: kit[3], apple_adapter: kit[4], android: kit[5], note, recorded_by: me,
});
const shownBookings = [
  B("1", "2026-12-01", "as@ailabs.instawork.com", "Bangalore", "Delhi", "Travel", "Flight", "6450", "MMT Wallet", "p1", "Yes", ["8", "2", "2", "1", "1", "1"], "PNR 6E-4521"),
  B("2", "2026-12-01", "as@ailabs.instawork.com", "Delhi Airport", "Gurgaon", "Travel", "Cab", "850", "Sid Credit Card", "p1", "No", ["", "", "", "", "", ""]),
  B("3", "2026-12-02", "vd@ailabs.instawork.com", "Delhi", "Delhi", "Stay", "Airbnb", "7200", "Airbnb", "p1", "No", ["", "", "", "", "", ""], "3 nights, Saket"),
  B("4", "2026-12-03", "mjoshi@ailabs.instawork.com", "Bangalore", "Pune", "Travel", "Flight", "4980", "MMT Wallet", "p2", "No", ["4", "1", "1", "", "1", ""]),
  B("5", "2026-12-04", "ahonnappakudarikotagi@ailabs.instawork.com", "Pune", "Mumbai", "Travel", "Cab", "3200", "Sid Credit Card", "p2", "No", ["4", "1", "1", "", "", "1"]),
  B("6", "2026-12-04", "vd@ailabs.instawork.com", "Bangalore", "Hyderabad", "Travel", "Flight", "3890", "MMT Wallet", "p3", "Yes", ["6", "2", "2", "1", "", "1"]),
];
const shownExpenses = [
  { expense_id: "e1", expense_date: "2026-12-02", sent_through: "MMT Wallet", amount: "20000", ifo: "", note: "Wallet top-up", recorded_by_name: "M Joshi", recorded_by: me },
  { expense_id: "e2", expense_date: "2026-12-03", sent_through: "Sid Credit Card", amount: "1200", ifo: "p1", note: "Excess baggage at counter", recorded_by_name: "AS", recorded_by: me },
];
const bookings = shownBookings;
const num = (v: string) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const byPaid = new Map<string, number>(PAID_FROM.map((p) => [p, 0]));
for (const r of [...shownBookings, ...shownExpenses]) byPaid.set(r.sent_through, (byPaid.get(r.sent_through) ?? 0) + num(r.amount));
const total = [...byPaid.values()].reduce((a, b) => a + b, 0);
const todays = bookings.filter((b) => b.booking_date === today);
const kitTotals = KIT.map(([k, label]) => [label, shownBookings.reduce((a, b) => a + num((b as Record<string, string>)[k]), 0)] as const);
const canDelete = (_: string) => true;
const user = { role: "admin" };

export default function TravelDesk() {
  void user; void canUseTravelDesk;
  return (
    <main className={styles.page}>
      <p className={styles.muted}>
        <a href="#">← Back</a>
      </p>
      <div>
        <h1>Travel Desk</h1>
        <p className={styles.muted}>Daily bookings for IFO travel and stays, the kit they carried, and spend by where it was paid from.</p>
      </div>

      {saved === "booking" && <p className={styles.ok}>Booking saved.</p>}
      {saved === "expense" && <p className={styles.ok}>Expense saved.</p>}
      {saved === "deleted" && <p className={styles.ok}>Deleted.</p>}
      {error && <p className={styles.error}>{error}</p>}

      <form className={`${styles.box} ${styles.form}`}>
        <label>
          IFO
          <select name="ifo" defaultValue={ifoFilter}>
            <option value="">All IFOs</option>
            {ifos.map((p) => (
              <option key={p.person_id} value={p.person_id}>{p.name || p.person_id}</option>
            ))}
          </select>
        </label>
        <label>
          Paid from
          <select name="paid" defaultValue={paidFilter}>
            <option value="">All</option>
            {PAID_FROM.map((p) => <option key={p}>{p}</option>)}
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
        {PAID_FROM.map((p) => (
          <div key={p} className={styles.card}>
            <span>{p}</span>
            <strong>{rupees(byPaid.get(p) ?? 0)}</strong>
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

      <details className={styles.box} open>
        <summary>+ Add today&apos;s booking</summary>
        <form  className={styles.form}>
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
            <select name="ifo" required defaultValue={ifoFilter}>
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
        <form  className={styles.form}>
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

      <h2>Bookings ({shownBookings.length})</h2>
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
            {shownBookings.map((b, i) => (
              <tr key={b.booking_id}>
                <td>{i + 1}</td>
                <td>{b.booking_date}</td>
                <td>{nameOfEmail(b.booked_by)}</td>
                <td>{b.from_place}</td>
                <td>{b.to_place}</td>
                <td>{b.travel_stay}</td>
                <td>{b.mode}</td>
                <td className={styles.num}>{rupees(b.amount)}</td>
                <td>{b.sent_through}</td>
                <td>{personName.get(b.ifo) ?? b.ifo}</td>
                <td>{b.baggage_addon}</td>
                {KIT.map(([k]) => <td key={k} className={styles.num}>{b[k] || "—"}</td>)}
                <td>{b.note}</td>
                <td>
                  {canDelete(b.recorded_by) && (
                    <form >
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

      <h2>Other expenses ({shownExpenses.length})</h2>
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
            {shownExpenses.map((e, i) => (
              <tr key={e.expense_id}>
                <td>{i + 1}</td>
                <td>{e.expense_date}</td>
                <td>{e.sent_through}</td>
                <td className={styles.num}>{rupees(e.amount)}</td>
                <td>{e.ifo ? (personName.get(e.ifo) ?? e.ifo) : "—"}</td>
                <td>{e.note}</td>
                <td>{e.recorded_by_name || e.recorded_by}</td>
                <td>
                  {canDelete(e.recorded_by) && (
                    <form >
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
