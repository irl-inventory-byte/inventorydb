import { allowedTypes, itemType, type ItemType } from './access';
import { STATUS_LABELS } from './labels';
import { REPORT_TYPE_LABEL } from './monthly-report';
import { isDemoRigId, isDemoRigViewer } from './rsm';
import type { Role, Status } from './schema';
import type { SlackPoster } from './slack-alert';
import { getSwitching } from './store';
import { refuseIfViewOnly } from './store/view-only';
import { istDate, istTimestamp } from './time';
import { buildXlsxAsync, type Cell } from './xlsx';

async function database() {
  const store = getSwitching();
  if (!store) throw new Error('Inventory database unavailable');
  await store.whenReady();
  if (store.state !== 'postgres') throw new Error('Inventory database not active');
  return store.pool;
}

// One statement gives items and hubs the same point in time. The outer guard
// skips the aggregation on restart; the primary key arbitrates concurrent starts.
export async function captureDaily(now = new Date()) {
  await refuseIfViewOnly();
  const db = await database();
  const day = istDate(now);
  const result = await db.query(`
    insert into inventory_daily(day, captured_at, groups_json)
    select $1, $2, (
      select coalesce(jsonb_agg(g), '[]'::jsonb) from (
        select coalesce(nullif(trim(h.city),''), nullif(trim(h.name),''), nullif(i.current_hub,''), 'No hub') as city,
          i.item_type, coalesce(nullif(i.status,''),'Not set') as status, array_agg(i.item_id order by i.item_id) as ids
        from items i left join hubs h on h.hub_id=i.current_hub
        group by 1,2,3
      ) g
    ) where not exists (select 1 from inventory_daily where day=$1)
    on conflict (day) do nothing`, [day, now]);
  return result.rowCount === 1;
}

// Only failed days need a settings row. Count attempts across restarts and claim
// each Slack post atomically, without holding a DB connection while Slack responds.
async function snapshotNotice(day: string, saved: boolean, post: SlackPoster) {
  const db = await database();
  const key = `inventory_daily_alert:${day}`;
  if (!saved) {
    // A failed request can still have committed, or another worker may have won.
    // A missing snapshot table itself also needs to trigger a warning.
    try {
      saved = (await db.query('select 1 from inventory_daily where day=$1', [day])).rowCount === 1;
    } catch (err) {
      if ((err as {code?: string}).code !== '42P01') throw err;
    }
  }
  if (!saved) {
    await db.query(`insert into settings as s (key,value,updated_at,updated_by)
      values ($1,'1',$2,'inventory-daily') on conflict (key) do update
      set value=case when s.value='1' then '2' else 'due' end, updated_at=$2
      where s.value in ('1','2')`, [key, istTimestamp()]);
  }

  const due = saved ? 'warned' : 'due';
  const sending = saved ? 'sending-recovery' : 'sending-warning';
  const stamp = istTimestamp();
  // Reclaim an interrupted delivery after two minutes. A successful capture
  // must not retire the timer while another worker is still posting its warning.
  const claim = await db.query(`update settings set value=$2, updated_at=$3
    where key=$1 and (value=$4 or (value in ($2,'sending-warning') and updated_at < $5))`,
    [key, sending, stamp, due, istTimestamp(new Date(Date.now() - 120_000))]);
  if (!claim.rowCount) {
    if (!saved) return false;
    const {rows} = await db.query('select value from settings where key=$1', [key]);
    return !['sending-warning', 'sending-recovery', 'warned'].includes(rows[0]?.value);
  }
  const finish = (value: string) => db.query(`update settings set value=$4
    where key=$1 and value=$2 and updated_at=$3`, [key, sending, stamp, value]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = saved
      ? `:white_check_mark: The daily inventory snapshot for ${day} (IST) is now available.`
      : `:warning: The daily inventory snapshot for ${day} (IST) is still missing after repeated attempts. Automatic retries will continue.`;
    await Promise.race([
      post(text),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Slack timed out')), 20_000);
      }),
    ]);
  } catch (err) {
    await finish(due);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  await finish(saved ? 'recovered' : 'warned');
  return saved;
}

let savedDay = '';
let running = false;
export async function dailyTick(post?: SlackPoster, now = new Date()) {
  const day = istDate(now);
  if (running || savedDay === day) return;
  running = true;
  try {
    let saved = false;
    try {
      if (await captureDaily(now)) console.info({event: 'inventory_daily_saved', day});
      saved = true;
    } catch (err) {
      console.error({event: 'inventory_daily_retry', day, code: (err as {code?: string})?.code});
    }
    if (post ? await snapshotNotice(day, saved, post) : saved) savedDay = day;
  } catch {
    console.error({event: 'inventory_daily_notice_retry', day});
  } finally { running = false; }
}

type SavedGroup = {city: string; item_type: string; status: Status; ids: string[]};
type Group = {city: string; type: ItemType; status: Status; ids: string[]};
export const statusLabel = (status: Status) => STATUS_LABELS[status] || status || 'Not set';
export const changeKinds = ['appeared', 'disappeared', 'city', 'status'] as const;
export type DailyFilters = {day: string; city: string; type: string; status: string; id: string;
  change: typeof changeKinds[number] | ''; direction: 'either' | 'origin' | 'destination'};
export function dailyFilters(params: URLSearchParams): DailyFilters {
  const change = changeKinds.find(kind => kind === params.get('change')) ?? '';
  const direction = params.get('direction');
  return {day: params.get('day') || '', city: params.get('city') || '', type: params.get('type') || '',
    status: params.get('status') || '', id: (params.get('id') || '').trim(), change,
    direction: change === 'city' && (direction === 'origin' || direction === 'destination') ? direction : 'either'};
}

type Viewer = {role: Role; email?: string | null};
type Snapshot = {day:string; captured_at:Date; groups_json:SavedGroup[]};
type Position = Pick<Group, 'city' | 'type' | 'status'>;

function matches(position: Position, filters: DailyFilters) {
  return (!filters.type || filters.type === position.type) && (!filters.city || filters.city === position.city)
    && (!filters.status || filters.status === position.status);
}

function visibleReport(user: Viewer, snapshot: Snapshot, filters: DailyFilters) {
  const types = allowedTypes(user.role);
  const demoAccess = isDemoRigViewer(user);
  const cities = new Set<string>();
  const statuses = new Set<Status>();
  const groups = new Map<string, Group>();
  const search = filters.id.toLowerCase();
  let hidden = 0;
  let count = 0;
  for (const row of snapshot.groups_json) {
    const type = itemType(row);
    if (!types.includes(type)) continue;
    const {city, status} = row;
    const key = JSON.stringify([city,type,status]);
    const include = matches({city,type,status}, filters);
    for (const id of row.ids) {
      // Do not expose a demo rig's city, status or even a search match through counts or filter options.
      if (!demoAccess && isDemoRigId(id)) {
        if (type === 'rig' && !filters.city && !filters.status && !search && (!filters.type || filters.type === 'rig')) hidden++;
        continue;
      }
      cities.add(city);
      statuses.add(status);
      if (!include || (search && !id.toLowerCase().includes(search))) continue;
      let group = groups.get(key);
      if (!group) {
        group = {city, type, status, ids: []};
        groups.set(key, group);
      }
      group.ids.push(id);
      count++;
    }
  }
  const sorted = [...groups.values()].sort((a,b) => a.city.localeCompare(b.city) || a.type.localeCompare(b.type) || a.status.localeCompare(b.status));
  return {day:snapshot.day, at: istTimestamp(snapshot.captured_at), types, cities: [...cities].sort(),
    statuses: [...statuses].sort(), groups: sorted, hidden, total: count + hidden};
}

type Report = ReturnType<typeof visibleReport>;
function positions(report: Report) {
  const index = new Map<string, Position>();
  for (const {ids, ...position} of report.groups) {
    for (const id of ids) index.set(id, position);
  }
  return index;
}

function compareReports(first: Report, last: Report, filters: DailyFilters) {
  const start = positions(first);
  const end = positions(last);
  const direction = filters.city && filters.change === 'city' ? filters.direction : 'either';
  const changes = [];
  for (const id of new Set([...start.keys(), ...end.keys()])) {
    const before = start.get(id);
    const after = end.get(id);
    const matchBefore = direction !== 'destination' && before && matches(before, filters);
    const matchAfter = direction !== 'origin' && after && matches(after, filters);
    if (!matchBefore && !matchAfter) continue;
    const city = before && after && before.city !== after.city;
    const status = before && after && before.status !== after.status;
    if (before && after && !city && !status) continue;
    if (filters.change === 'appeared' && before) continue;
    if (filters.change === 'disappeared' && after) continue;
    if (filters.change === 'city' && !city) continue;
    if (filters.change === 'status' && !status) continue;
    const change = !before ? 'Appeared' : !after ? 'Disappeared' :
      city && status ? 'City and status changed' : city ? 'City changed' : 'Status changed';
    changes.push({id, before, after, change});
  }
  changes.sort((a,b) => a.id.localeCompare(b.id));
  return {from:first.day, to:last.day, changes,
    cities:[...new Set([...first.cities, ...last.cities])].sort(),
    statuses:[...new Set([...first.statuses, ...last.statuses])].sort()};
}

// dailyReport lists IST calendar dates newest first. Use UTC only for
// calendar arithmetic on those labels, independent of the server's timezone.
export function snapshotGapRanges(dates: readonly string[]) {
  const dayMs = 86_400_000;
  const label = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const gaps: {range:string; before:string; after:string}[] = [];
  for (let i = 1; i < dates.length; i++) {
    const first = Date.parse(dates[i]) + dayMs;
    const last = Date.parse(dates[i - 1]) - dayMs;
    if (first > last) continue;
    const range = first === last ? label(first) : `${label(first)} to ${label(last)}`;
    gaps.push({range, before:dates[i], after:dates[i - 1]});
  }
  return gaps;
}

export function snapshotGaps(dates: readonly string[], interval?: {from: string; to: string}) {
  if (interval) dates = dates.filter(day => day >= interval.from && day <= interval.to);
  return snapshotGapRanges(dates).map(gap => gap.range);
}

export async function dailyReport(user: Viewer, filters: DailyFilters, compare = '') {
  const db = await database();
  const dates = (await db.query<{day:string}>('select day from inventory_daily order by day desc')).rows.map(r => r.day);
  const day = filters.day || dates[0];
  const missing = {dates, report:null, comparison:null};
  if (!dates.includes(day) || (compare && !dates.includes(compare))) return missing;
  const {rows} = await db.query<Snapshot>(
    'select day, captured_at, groups_json from inventory_daily where day=$1 or day=$2 order by day', [day, compare || day]);
  if (!rows.length || (compare && compare !== day && rows.length !== 2)) return missing;
  if (!compare) return {dates, report:visibleReport(user, rows[0], filters), comparison:null};

  // Match IDs before applying location and status filters so moves across a
  // filter boundary aren't mistaken for appearances or disappearances.
  const idOnly = {...filters, city:'', type:'', status:''};
  const first = visibleReport(user, rows[0], idOnly);
  const last = rows[1] ? visibleReport(user, rows[1], idOnly) : first;
  return {dates, report:day === first.day ? first : last, comparison:compareReports(first, last, filters)};
}

export function comparisonWorkbook({from, to, changes}: ReturnType<typeof compareReports>, coverageDates: readonly string[]) {
  const fields = (position?: Position) => position
    ? [position.city, statusLabel(position.status), REPORT_TYPE_LABEL[position.type]]
    : ['Not present', '', ''];
  const sheets = [{
    name:`${from} to ${to}`,
    header:['Item ID', 'Change', 'Before date (IST)', 'Before city', 'Before status', 'Before asset type',
      'After date (IST)', 'After city', 'After status', 'After asset type'],
    rows:changes.map(({id, change, before, after}) =>
      [id, change, from, ...fields(before), to, ...fields(after)]),
  }];
  const gaps = snapshotGaps(coverageDates, {from, to});
  if (gaps.length) {
    sheets.push({
      name:'Coverage',
      header:['Missing snapshots (IST)'],
      rows:gaps.map(gap => [gap]),
    });
  }
  return buildXlsxAsync(sheets);
}

export function dailyWorkbook(report: Report) {
  const summary: Cell[][] = [];
  const items: Cell[][] = [];
  const header = ['Date (IST)', 'Captured (IST)', 'City', 'Asset type', 'Item status'];
  const stamp = [report.day, report.at];
  for (const g of report.groups) {
    const fields = [...stamp, g.city, REPORT_TYPE_LABEL[g.type], statusLabel(g.status)];
    summary.push([...fields, g.ids.length]);
    for (const id of g.ids) items.push([...fields, id]);
  }
  if (report.hidden) summary.push([...stamp, '', 'Demo rigs (count only)', '', report.hidden]);
  summary.push([...stamp, 'Total', '', '', report.total]);
  return buildXlsxAsync([{name:'Summary', header:[...header,'Items'], rows:summary},
    {name:'Item IDs', header:[...header,'Item ID'], rows:items}]);
}
