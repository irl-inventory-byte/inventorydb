import Link from 'next/link';
import { ITEM_STATUS_ROLES } from '@/lib/access';
import { requireRole } from '@/lib/authz';
import { changeKinds, dailyFilters, dailyReport, dailyTotals, snapshotGapRanges, snapshotGaps, statusLabel } from '@/lib/inventory-daily';
import { one } from '@/lib/labels';
import { REPORT_TYPE_LABEL } from '@/lib/monthly-report';
import { formatIst, istDate } from '@/lib/time';
import styles from '../../admin/admin.module.css';
import DownloadExcel from '../DownloadExcel';
import s from './daily.module.css';

export const metadata = { title: 'Daily Summary · Item status' };
const num = (n: number) => n.toLocaleString('en-IN');
const path = '/item-status/daily';
const inlineGapLimit = 3;
const changeLabels = {appeared:'Appeared', disappeared:'Disappeared', city:'City changed', status:'Status changed'};

export default async function DailySummary({searchParams}: {searchParams: Promise<Record<string,string|string[]|undefined>>}) {
  const user = await requireRole(...ITEM_STATUS_ROLES);
  const sp = await searchParams;
  const filters = dailyFilters(new URLSearchParams(Object.entries(sp).map(([k,v]) => [k,one(v)])));
  const compare = one(sp.compare);
  const data = await dailyReport(user, filters, compare).catch(() => {
    console.error({event:'inventory_daily_read_failed'});
    return null;
  });
  const gaps = data && user.role === 'admin' && !user.viewOnly ? snapshotGapRanges(data.dates) : [];
  const report = data?.report;
  const comparison = data?.comparison;
  const comparisonGaps = data && gaps.length && comparison ? snapshotGaps(data.dates, comparison) : [];
  const options = comparison ?? report;
  const day = report?.day ?? filters.day;
  const {change, direction, ...singleDayFilters} = filters;
  const origins = new Map<string, number>();
  if (comparison && change === 'city' && direction === 'destination' && filters.city) {
    for (const {before} of comparison.changes) {
      if (before) origins.set(before.city, (origins.get(before.city) ?? 0) + 1);
    }
  }
  const query = new URLSearchParams({...singleDayFilters, day}).toString();
  const downloadQuery = comparison ? new URLSearchParams({...filters, day, compare}).toString() : query;
  return <main className={`${styles.pageWide} ${s.page}`}>
    <Link href="/item-status">← Item status</Link>
    <div className={s.heading}>
      <h1>Daily Summary</h1>
      {report && (!comparison || comparison.from !== comparison.to) &&
        <DownloadExcel key={downloadQuery} href={`/api/inventory-status/daily?${downloadQuery}`} label="Download Excel"
        style={{border:'1px solid var(--edge)',borderRadius:8,minHeight:44,padding:'8px 14px'}} />}
    </div>
    <p className={styles.muted}>One snapshot per day at midnight IST, or when the app next starts. Past dates show the inventory as it was then.</p>
    {gaps.length > inlineGapLimit ? <details className={`${styles.details} ${styles.error}`}>
      <summary>Full history · Missing snapshots (IST): {num(gaps.length)} gaps</summary>
      <ul>{gaps.map(({range, before, after}) => {
        const target = new URLSearchParams({...singleDayFilters, day:after, compare:before});
        const current = comparison?.from === before && comparison.to === after;
        return <li key={range}>{range} · <Link prefetch={false} href={`${path}?${target}`}
          aria-current={current ? 'true' : undefined}>
          Compare {before} → {after}
        </Link></li>;
      })}</ul>
    </details> : gaps.length > 0 && <p role="status" className={styles.error}>
      Full history · <strong>Missing snapshots (IST):</strong> {gaps.map(gap => gap.range).join('; ')}.
    </p>}
    {!data ? <p role="alert" className={styles.error}>Could not load saved inventory. <Link href={path}>Try again</Link></p>
      : !report || !options ? <p role="status">{!data.dates.length ? 'No snapshots saved yet.' : compare
        ? 'Cannot compare: a selected date has no saved snapshot.' : 'No snapshot for that date.'} <Link href={path}>Check latest</Link></p>
      : <>
        {data.dates[0] !== istDate(new Date()) && <p role="status">Today’s snapshot is not available yet. Latest saved date: {data.dates[0]}.</p>}
        <form key={`${query}:${compare}:${change}:${direction}`} className={s.filters} action={path} method="get">
          <label>Saved date (IST)<select name="day" defaultValue={day}>
            {data.dates.map(d => <option key={d}>{d}</option>)}
          </select></label>
          <label>Compare with (IST)<select name="compare" defaultValue={compare}>
            <option value="">Single day</option>
            {data.dates.map(d => <option key={d}>{d}</option>)}
          </select></label>
          {comparison && <label>Change kind<select name="change" defaultValue={change}>
            <option value="">All changes</option>
            {changeKinds.map(kind => <option key={kind} value={kind}>{changeLabels[kind]}</option>)}
          </select></label>}
          <label>City<select name="city" defaultValue={filters.city}>
            <option value="">All cities</option>
            {filters.city && !options.cities.includes(filters.city) && <option>{filters.city}</option>}
            {options.cities.map(city => <option key={city}>{city}</option>)}
          </select></label>
          {comparison && <label>For “City changed”<select name="direction" defaultValue={direction}>
            <option value="either">Either direction</option>
            <option value="origin">Origin (out of city)</option>
            <option value="destination">Destination (into city)</option>
          </select></label>}
          <label>Asset type<select name="type" defaultValue={filters.type}>
            <option value="">All assets</option>
            {report.types.map(type => <option key={type} value={type}>{REPORT_TYPE_LABEL[type]}</option>)}
          </select></label>
          <label>Item status<select name="status" defaultValue={filters.status}>
            <option value="">All statuses</option>
            {filters.status && !options.statuses.some(st => st === filters.status) && <option>{filters.status}</option>}
            {options.statuses.map(st => <option key={st} value={st}>{statusLabel(st)}</option>)}
          </select></label>
          <label>Item ID<input type="search" name="id" defaultValue={filters.id} placeholder="Full or partial ID" /></label>
          <div><button>Apply filters</button><Link href={`${path}?day=${day}`}>Reset</Link></div>
        </form>
        {comparison ? comparison.from === comparison.to ? <p role="status">Choose two different saved dates to compare.</p> : <>
          <div className={s.heading}>
            <h2>{num(comparison.changes.length)} visible {comparison.changes.length === 1 ? 'change' : 'changes'}</h2>
            <Link href={`${path}?${query}`}>Back to {day}</Link>
          </div>
          <p className={styles.muted}>{comparison.from} → {comparison.to} (IST). {filters.city && direction !== 'either'
            ? `Filters match the ${direction === 'origin' ? 'earlier' : 'later'} day.`
            : 'Filters match either day.'} Appeared and disappeared refer only to visible IDs.</p>
          {gaps.length > 0 && <p role="status" className={comparisonGaps.length ? styles.error : styles.muted}>
            {comparisonGaps.length
              ? <><strong>Missing snapshots in this comparison (IST):</strong> {comparisonGaps.join('; ')}.</>
              : 'No snapshots are missing in this comparison.'}
          </p>}
          {origins.size > 0 && <section aria-label="Incoming items by origin city">
            <h3>Incoming items to {filters.city} by origin city</h3>
            <dl className={s.origins}>
              {[...origins].sort(([a], [b]) => a.localeCompare(b)).map(([city, count]) =>
                <div key={city}><dt>{city}</dt><dd>{num(count)}</dd></div>)}
            </dl>
          </section>}
          {comparison.changes.length ? <div className={s.changes}>
            <table className={styles.table}>
              <thead><tr><th>Item ID</th><th>Change</th><th>Before · {comparison.from}</th><th>After · {comparison.to}</th></tr></thead>
              <tbody>{comparison.changes.map(({id,change,before,after}) => <tr key={id}>
                <td><strong>{id}</strong></td><td>{change}</td>
                {[before,after].map((position,i) => <td key={i} data-label={i ? 'After' : 'Before'}>
                  {position ? <>{position.city} · {statusLabel(position.status)} · {REPORT_TYPE_LABEL[position.type]}</> : 'Not present'}
                </td>)}
              </tr>)}</tbody>
            </table>
          </div> : <p role="status">No visible changes match these filters.</p>}
        </> : <>
        <div className={s.heading}>
          <h2>{num(report.total)} {report.total === 1 ? 'item' : 'items'}</h2>
          <span className={styles.muted}>Saved {formatIst(report.at)} IST</span>
        </div>
        {report.hidden > 0 && <p className={styles.muted}>Includes {num(report.hidden)} demo rigs in the total only. City, status and ID filters exclude these rigs.</p>}
        {report.groups.length ? <>
        <div className={s.totals}>
          {dailyTotals(report).map(section => (
            <section key={section.key} aria-label={`Totals by ${section.title}`}>
              <h3>{section.title}{section.key === 'status' && ' / Status ID'}</h3>
              <ul>
                {section.rows.map(row => {
                  const params = new URLSearchParams(query);
                  params.set(section.key, row.value);
                  return <li key={row.value}>
                    <Link prefetch={false} href={`${path}?${params}#inventory-details`}>
                      <span>{row.label}
                        {section.key === 'status' && row.label !== row.value && <code>{row.value}</code>}
                      </span>
                      <strong>{num(row.count)}</strong>
                    </Link>
                  </li>;
                })}
              </ul>
            </section>
          ))}
        </div>
        <h2 id="inventory-details" className={s.detailHeading}>Inventory by city, asset and status</h2>
        <div className={s.results}>
          <table className={styles.table}>
            <thead><tr><th>City</th><th>Asset type</th><th>Item status</th><th>Count</th><th>Item IDs</th></tr></thead>
            <tbody>{report.groups.map(g => <tr key={JSON.stringify([g.city,g.type,g.status])}>
              <td>{g.city}</td><td>{REPORT_TYPE_LABEL[g.type]}</td><td>{statusLabel(g.status)}</td>
              <td><strong>{num(g.ids.length)}</strong></td>
              <td><details><summary>View IDs</summary><div className={s.ids} tabIndex={0}>{g.ids.join(', ')}</div></details></td>
            </tr>)}</tbody>
          </table>
        </div></> : <p>{report.hidden ? 'No individual items to display.' : 'No items match these filters.'}</p>}
        </>}
      </>}
  </main>;
}
