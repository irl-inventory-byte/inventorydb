import Link from "next/link";
import { requireRole } from "@/lib/authz";
import { one } from "@/lib/labels";
import { storeFor, typeParam } from "@/lib/access";
import { istTimestamp } from "@/lib/time";
import {
  WEEKS_SHOWN,
  addDays,
  computeHeadcount,
  daysBetween,
  hourLabel,
  mondayOf,
  type Mode,
} from "@/lib/headcount";
import TypeSwitch from "../../TypeSwitch";
import { ColumnChart, n, type Column } from "../charts";
import styles from "../dashboard.module.css";

const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const MAX_DAYS = 366;
const HEADCOUNT_ROLES = new Set(["fo", "ifo"]);

const PEOPLE_SERIES = [
  { label: "FO", color: "var(--series-1)" },
  { label: "IFO", color: "var(--series-2)" },
];
const MOVE_SERIES = [
  { label: "Check-outs", color: "var(--series-1)" },
  { label: "Returns", color: "var(--series-3)" },
];

const SHORT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const short = (day: string) => SHORT.format(new Date(`${day}T00:00:00Z`));
const shortHour = (h: number) => (h === 0 ? "12a" : h < 12 ? `${h}a` : h === 12 ? "12p" : `${h - 12}p`);
const dec = (v: number) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 1 }).format(v);

export default async function HeadcountPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const user = await requireRole();
  const sp = await searchParams;
  const type = typeParam(one(sp.type), user.role);
  const store = storeFor(user.role, type);
  const [people, hubs] = await Promise.all([store.list("people"), store.list("hubs")]);

  // Filters.
  const today = istTimestamp().slice(0, 10);
  let to = DAY_RE.test(one(sp.to) ?? "") ? one(sp.to)! : today;
  if (to > today) to = today;
  let from = DAY_RE.test(one(sp.from) ?? "") ? one(sp.from)! : addDays(to, -29);
  if (from > to) from = to;
  if (daysBetween(from, to).length > MAX_DAYS) from = addDays(to, -(MAX_DAYS - 1));
  const mode: Mode = one(sp.mode) === "sum" ? "sum" : "avg";
  const cityOf = new Map(hubs.map((h) => [h.hub_id, (h.city || h.name || h.hub_id).trim()]));
  const cities = [...new Set(cityOf.values())].sort((a, b) => a.localeCompare(b));
  const cityPick = cities.find((c) => c === one(sp.city)) ?? "";
  const hubChoices = hubs.filter((h) => !cityPick || cityOf.get(h.hub_id) === cityPick).sort((a, b) => a.name.localeCompare(b.name));
  const hub = hubChoices.some((h) => h.hub_id === one(sp.hub)) ? one(sp.hub)! : "";
  const hubFilter = hub ? [hub] : cityPick ? hubChoices.map((h) => h.hub_id) : undefined;

  // Week-on-week: the last WEEKS_SHOWN weeks (Monday to Sunday), up to the week of the range's last day.
  const lastMonday = mondayOf(to);
  const weekStarts = Array.from({ length: WEEKS_SHOWN }, (_, i) => addDays(lastMonday, -7 * (WEEKS_SHOWN - 1 - i)));
  const first = weekStarts[0] < from ? weekStarts[0] : from;
  const lastDay = to > addDays(lastMonday, 6) ? to : addDays(lastMonday, 6) < today ? addDays(lastMonday, 6) : today;
  const span = { since: `${first}T00:00:00+05:30`, until: `${addDays(lastDay, 1)}T00:00:00+05:30`, hubs: hubFilter };

  const roleOf = new Map(people.filter((p) => HEADCOUNT_ROLES.has(p.role)).map((p) => [p.person_id, p.role]));
  const foIds = [...roleOf.keys()];
  const [out, back, moves] = foIds.length
    ? await Promise.all([
        store.countEvents({ ...span, actions: ["check_out"], toIds: foIds }, ["day", "hour", "hub", "to_id"]),
        store.countEvents({ ...span, actions: ["receive"], fromIds: foIds }, ["day", "hour", "hub", "from_id"]),
        store.countEvents({ ...span, actions: ["check_out", "receive"] }, ["day", "hour", "hub", "action"]),
      ])
    : [[], [], await store.countEvents({ ...span, actions: ["check_out", "receive"] }, ["day", "hour", "hub", "action"])];

  const h = computeHeadcount({ out, back, moves, roleOf, cityOf, from, to, weekStarts, today });

  // Avg = per day (per day of that weekday / of that week); Sum = the total over the range.
  const avg = mode === "avg";
  const per = (v: number, days: number) => (avg ? (days ? v / days : 0) : v);
  const decimals = avg ? 1 : 0;
  const show = (v: number, days: number) => (avg ? dec(per(v, days)) : n(v));

  const hourCols: Column[] = h.hours.map((r) => ({
    key: String(r.hour),
    label: r.hour % 3 === 0 ? shortHour(r.hour) : "",
    title: hourLabel(r.hour),
    values: [per(r.fo, h.days), per(r.ifo, h.days)],
  }));
  const hourMoveCols: Column[] = h.hours.map((r) => ({
    key: String(r.hour),
    label: r.hour % 3 === 0 ? shortHour(r.hour) : "",
    title: hourLabel(r.hour),
    values: [per(r.checkouts, h.days), per(r.returns, h.days)],
  }));
  const weekdayCols: Column[] = h.weekdays.map((r) => ({
    key: r.day,
    label: r.day,
    title: `${r.day} (${r.days} day${r.days === 1 ? "" : "s"})`,
    values: [per(r.checkouts, r.days), per(r.returns, r.days)],
  }));
  const weekdayPeopleCols: Column[] = h.weekdays.map((r) => ({
    key: r.day,
    label: r.day,
    title: `${r.day} (${r.days} day${r.days === 1 ? "" : "s"})`,
    values: [per(r.people, r.days)],
  }));
  const weekCols: Column[] = h.weeks.map((r) => ({
    key: r.start,
    label: short(r.start),
    title: `Week of ${short(r.start)}${r.days < 7 ? ` (${r.days} day${r.days === 1 ? "" : "s"} so far)` : ""}`,
    values: [per(r.checkouts, r.days), per(r.returns, r.days)],
  }));

  const params: Record<string, string> = { city: cityPick, hub, from, to, mode };
  const modeHref = (m: Mode) => {
    const q = new URLSearchParams(Object.entries({ ...params, mode: m, type }).filter(([, v]) => v));
    return `/dashboard/headcount?${q}`;
  };
  const scopeName = hub ? (hubs.find((x) => x.hub_id === hub)?.name ?? hub) : cityPick || "all cities";
  const unitPeople = avg ? "FOs / IFOs per day" : "FO / IFO person-hours";
  const unitMoves = avg ? "items per day" : "items";

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <Link href="/dashboard/analytics">← More analytics</Link>
        </p>

        <h1>Headcount &amp; transactions</h1>
        <p className={styles.muted}>
          Headcount = different FOs / IFOs who took or returned kit at a hub in that hour. Transactions = items
          checked out or returned. City = the city of the hub where it was recorded.
        </p>

        <TypeSwitch role={user.role} current={type} path="/dashboard/headcount" params={params} />

        <form className={styles.filters} method="get">
          {type && <input type="hidden" name="type" value={type} />}
          <input type="hidden" name="mode" value={mode} />
          <select name="city" defaultValue={cityPick} aria-label="City">
            <option value="">All cities</option>
            {cities.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select name="hub" defaultValue={hub} aria-label="Hub">
            <option value="">{cityPick ? `All hubs in ${cityPick}` : "All hubs"}</option>
            {hubChoices.map((x) => (
              <option key={x.hub_id} value={x.hub_id}>
                {x.name}
              </option>
            ))}
          </select>
          <label className={styles.muted}>
            From <input type="date" name="from" defaultValue={from} max={today} style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid var(--border)", font: "inherit" }} />
          </label>
          <label className={styles.muted}>
            To <input type="date" name="to" defaultValue={to} max={today} style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid var(--border)", font: "inherit" }} />
          </label>
          <button type="submit">Apply</button>
          {(cityPick || hub || one(sp.from) || one(sp.to)) && (
            <Link href={`/dashboard/headcount?${new URLSearchParams(Object.entries({ mode, type }).filter(([, v]) => v))}`} className={styles.link}>
              Reset
            </Link>
          )}
        </form>

        <nav className={styles.tabs} aria-label="Show numbers as">
          {(["avg", "sum"] as const).map((m) =>
            m === mode ? (
              <span key={m} className={`${styles.tab} ${styles.tabOn}`} aria-current="page">
                {m === "avg" ? "Average per day" : "Sum total"}
              </span>
            ) : (
              <Link key={m} href={modeHref(m)} className={styles.tab}>
                {m === "avg" ? "Average per day" : "Sum total"}
              </Link>
            ),
          )}
        </nav>

        <section className={styles.card} aria-label="Overview">
          <p className={styles.muted} style={{ marginBottom: 10 }}>
            {scopeName} · {short(from)} – {short(to)} ({h.days} day{h.days === 1 ? "" : "s"})
          </p>
          <div className={styles.tiles}>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Different FOs / IFOs</span>
              <span className={styles.tileValue}>{n(h.people)}</span>
              <span className={styles.muted}>
                {n(h.fos)} FO · {n(h.ifos)} IFO
              </span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>{avg ? "FOs / IFOs active per day" : "FO / IFO active days"}</span>
              <span className={styles.tileValue}>{show(h.personDays, h.days)}</span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Peak hour (headcount)</span>
              <span className={styles.tileValue}>{hourLabel(h.peakHour)}</span>
              {h.peakHour >= 0 && (
                <span className={styles.muted}>
                  {show(h.hours[h.peakHour].fo + h.hours[h.peakHour].ifo, h.days)} {avg ? "per day" : "in total"}
                </span>
              )}
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>{avg ? "Check-outs per day" : "Check-outs"}</span>
              <span className={styles.tileValue}>{show(h.checkouts, h.days)}</span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>{avg ? "Returns per day" : "Returns"}</span>
              <span className={styles.tileValue}>{show(h.returns, h.days)}</span>
            </div>
          </div>
        </section>

        <div className={styles.grid2}>
          <section className={styles.card} aria-label="Headcount by hour">
            <h2>Headcount by hour</h2>
            <p className={styles.muted}>
              {avg ? "Average different FOs / IFOs per day in each hour." : "Different FOs / IFOs in each hour, added up over the days."}
            </p>
            <ColumnChart columns={hourCols} series={PEOPLE_SERIES} unit={unitPeople} decimals={decimals} />
          </section>

          <section className={styles.card} aria-label="Transactions by hour">
            <h2>Transactions by hour</h2>
            <p className={styles.muted}>{avg ? "Average items per day in each hour." : "Items in each hour, added up over the days."}</p>
            <ColumnChart columns={hourMoveCols} series={MOVE_SERIES} unit={unitMoves} decimals={decimals} />
          </section>

          <section className={styles.card} aria-label="Transactions by weekday">
            <h2>Transactions by weekday</h2>
            <p className={styles.muted}>{avg ? "Average items per Monday, Tuesday, … in the range." : "All items on each weekday in the range."}</p>
            <ColumnChart columns={weekdayCols} series={MOVE_SERIES} unit={unitMoves} decimals={decimals} wide />
          </section>

          <section className={styles.card} aria-label="Headcount by weekday">
            <h2>Headcount by weekday</h2>
            <p className={styles.muted}>
              {avg ? "Average different FOs / IFOs per Monday, Tuesday, … in the range." : "Different FOs / IFOs per day, added up for each weekday."}
            </p>
            <ColumnChart columns={weekdayPeopleCols} series={[{ label: "FOs / IFOs", color: "var(--series-2)" }]} unit={unitPeople} decimals={decimals} wide />
          </section>
        </div>

        <section className={styles.card} aria-label="Week on week">
          <h2>Week on week (last {WEEKS_SHOWN} weeks)</h2>
          <p className={styles.muted}>
            Weeks run Monday to Sunday, up to the week of {short(to)}.{" "}
            {avg ? "Average items per day of the week (this week: days so far)." : "All items in the week."} Uses the city, hub and item filters; not the From date.
          </p>
          <ColumnChart columns={weekCols} series={MOVE_SERIES} unit={unitMoves} decimals={decimals} wide />
          <div className={styles.tableScroll} style={{ marginTop: 12 }}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Week of</th>
                  <th className={styles.num}>{avg ? "Check-outs / day" : "Check-outs"}</th>
                  <th className={styles.num}>{avg ? "Returns / day" : "Returns"}</th>
                  <th className={styles.num}>Different FOs / IFOs</th>
                  <th className={styles.num}>Change in items</th>
                </tr>
              </thead>
              <tbody>
                {h.weeks.map((w, i) => {
                  const cur = per(w.checkouts + w.returns, w.days);
                  const prev = i ? per(h.weeks[i - 1].checkouts + h.weeks[i - 1].returns, h.weeks[i - 1].days) : 0;
                  const change = i && prev ? Math.round(((cur - prev) / prev) * 100) : null;
                  return (
                    <tr key={w.start}>
                      <td>
                        {short(w.start)}
                        {w.days < 7 && <span className={styles.muted}> ({w.days}d so far)</span>}
                      </td>
                      <td className={styles.num}>{show(w.checkouts, w.days)}</td>
                      <td className={styles.num}>{show(w.returns, w.days)}</td>
                      <td className={styles.num}>{n(w.people)}</td>
                      <td className={styles.num}>{change === null ? "—" : `${change > 0 ? "+" : ""}${change}%`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className={styles.card} aria-label="By city">
          <h2>By city</h2>
          {h.cities.length === 0 ? (
            <p className={styles.muted}>No handovers in this range.</p>
          ) : (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>City</th>
                    <th className={styles.num}>Different FOs / IFOs</th>
                    <th className={styles.num}>{avg ? "Active per day" : "Active days"}</th>
                    <th className={styles.num}>Peak hour</th>
                    <th className={styles.num}>{avg ? "Peak headcount / day" : "Peak headcount"}</th>
                    <th className={styles.num}>{avg ? "Check-outs / day" : "Check-outs"}</th>
                    <th className={styles.num}>{avg ? "Returns / day" : "Returns"}</th>
                    <th className={styles.num}>Items per FO / IFO day</th>
                  </tr>
                </thead>
                <tbody>
                  {h.cities.map((c) => (
                    <tr key={c.city}>
                      <td>
                        <Link href={`/dashboard/headcount?${new URLSearchParams(Object.entries({ ...params, city: c.city, hub: "", type }).filter(([, v]) => v))}`}>
                          {c.city}
                        </Link>
                      </td>
                      <td className={styles.num}>{n(c.people)}</td>
                      <td className={styles.num}>{show(c.personDays, h.days)}</td>
                      <td className={styles.num}>{hourLabel(c.peakHour)}</td>
                      <td className={styles.num}>{show(c.peakHeads, h.days)}</td>
                      <td className={styles.num}>{show(c.checkouts, h.days)}</td>
                      <td className={styles.num}>{show(c.returns, h.days)}</td>
                      <td className={styles.num}>{c.personDays ? dec(c.foItems / c.personDays) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <details className={styles.details}>
          <summary>Hour-by-hour table</summary>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Hour</th>
                  <th className={styles.num}>FO</th>
                  <th className={styles.num}>IFO</th>
                  <th className={styles.num}>Check-outs</th>
                  <th className={styles.num}>Returns</th>
                </tr>
              </thead>
              <tbody>
                {h.hours.map((r) => (
                  <tr key={r.hour}>
                    <td>{hourLabel(r.hour)}</td>
                    <td className={styles.num}>{show(r.fo, h.days)}</td>
                    <td className={styles.num}>{show(r.ifo, h.days)}</td>
                    <td className={styles.num}>{show(r.checkouts, h.days)}</td>
                    <td className={styles.num}>{show(r.returns, h.days)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </main>
    </div>
  );
}
