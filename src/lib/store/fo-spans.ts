import type { PoolClient } from "pg";

/**
 * Field usage over long ranges (up to a year) from a few per-item rows, so the read does not grow with the
 * range (fo_use_days has about one row per check-out: a year is millions of rows at 5 lakh events a day).
 *
 * `fo_use_spans` adds an item's day rows (fo_use_days) up over aligned spans of 2^lvl days (lvl 0 .. MAX_LVL),
 * counted in days since 1970-01-01: a span of level lvl starts on a day number divisible by 2^lvl. Any range of
 * whole days splits into at most about 2 * MAX_LVL + range / 2^MAX_LVL of them (spanPlan), so a year is ~10 to 17
 * rows per item instead of hundreds. Each row has the span's uses, seconds and open check-outs (the same sums
 * as its day rows), `pairs`: how many FOs used the item in the span, and `gaps`: for those FOs that also used
 * it at most GAP_MAX days before the span, how many days before its start that was (sorted).
 *
 * The FOs of an item over spans that cover [from, to) in order: each FO counted in the first span it uses the
 * item in, i.e. where it did not use it from `from` to the span's start: its gap is above start - from (or it
 * has none). Per row: pairs - width_bucket(start - from, gaps) (= how many gaps are ≤ start - from).
 *
 * To work out the gaps, each day row keeps `prev_d`: the day number of the same item + FO pair's previous day
 * of use, when at most GAP_MAX days before (else null).
 *
 * Kept by the app under the per-item locks, right after the item's day rows change (refreshFo), by the
 * differences of those day rows only (refreshSpans), never by rereading the item's history. A rebuild sets
 * everything up for all items (FoCheckouts).
 */

/** The longest gap (days) kept: ranges up to GAP_MAX + 1 days long can be read from the spans. */
export const GAP_MAX = 366;
/** The longest span: 2^MAX_LVL days. */
export const MAX_LVL = 7;

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Days since 1970-01-01 of an IST day (YYYY-MM-DD). */
export function dayNum(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

/** The day (YYYY-MM-DD) of a day number. */
export function dayText(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** A day row's day (column / expression `d`) is a real date: only those are added up in spans. */
export const DAY_OK_SQL = (d: string) => `(${d} ~ '^\\d{4}-\\d{2}-\\d{2}$' and pg_input_is_valid(${d}, 'date'))`;
/** dayNum in SQL (for days passing DAY_OK_SQL). */
export const DAY_NUM_SQL = (d: string) => `(${d}::date - date '1970-01-01')`;
/** The FO of a day row (alias `f`): its person id, or the name when there is none. */
export const FO_SQL = (f: string) => `(case when ${f}.to_id <> '' then ${f}.to_id else ${f}.to_person end)`;

/** The spans covering [from, to) (YYYY-MM-DD, `to` exclusive), or null when they cannot be read from spans. */
export function spanPlan(from: string | undefined, to: string | undefined): { from: number; lvls: number[]; starts: number[] } | null {
  if (!from || !to || !DAY_RE.test(from) || !DAY_RE.test(to)) return null;
  const f = dayNum(from);
  const t = dayNum(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || dayText(f) !== from || dayText(t) !== to) return null;
  if (f < 0 || t <= f || t - f > GAP_MAX + 1) return null;
  const lvls: number[] = [];
  const starts: number[] = [];
  for (let cur = f; cur < t; ) {
    let l = MAX_LVL;
    while (l > 0 && (cur % 2 ** l !== 0 || cur + 2 ** l > t)) l--;
    lvls.push(l);
    starts.push(cur);
    cur += 2 ** l;
  }
  return { from: f, lvls, starts };
}

/** A day row's FO and hub columns (the fo_use_days key besides day and item), and how its uses changed (net). */
export interface DayRowDelta {
  to_id: string;
  to_person: string;
  hub: string;
  from_hub: string;
  uses: number;
}

/**
 * An item and a day (YYYY-MM-DD) whose day rows changed; '' = all of them (the item is worked out afresh). With
 * `row`: that day row's uses changed by row.uses (FOs may have started or stopped using the item that day);
 * without: only the day's seconds / open check-outs changed.
 */
export interface SpanChange {
  item_id: string;
  day: string;
  row?: DayRowDelta;
}

/** The FO of a day row (as FO_SQL). */
const foOf = (r: { to_id: string; to_person: string }) => (r.to_id !== "" ? r.to_id : r.to_person);
/** The day number of a real date (YYYY-MM-DD) on or after 1970-01-01, else null. */
const okDayNum = (d: string): number | null => (DAY_RE.test(d) && dayText(dayNum(d)) === d && dayNum(d) >= 0 ? dayNum(d) : null);

/**
 * Bring prev_d of the items' day rows and their fo_use_spans rows up to date with their day rows. Call with
 * the items locked (lockItems), after their day rows changed (and rows with uses = 0 were removed), in the same
 * transaction, with every day row change (SpanChange).
 *
 * The cost follows the changes, not the items' histories (a 300-item save used to reread every day row of its
 * items since the start of the current 128-day span block: seconds at 5 lakh events a day):
 * - The spans' sums (uses, secs, open_n, open_s) move by each changed day's difference: its day rows now minus
 *   its level-0 span (which held the day's old sums), added to the 2^lvl-day spans holding the day.
 * - pairs / gaps change only for the FOs that started or stopped using the item on a changed day. An FO's part
 *   of a span is: whether it used the item in the span (first use a), and the gap start - b to its last use
 *   b before the span when a - b <= GAP_MAX. Those are looked up on the (item, FO, day) index, before (the
 *   day rows now, but the added days left out and the removed ones put back) and after, and the span moves by
 *   the difference. It can change only in spans holding a changed day d, or holding the FO's next use after d
 *   (within GAP_MAX), starting after d.
 * - prev_d likewise changes only for the rows of those FOs on the changed days and their next use after them
 *   (and new day rows, of any FO, on the changed days).
 */
export async function refreshSpans(db: PoolClient, changes: SpanChange[]): Promise<void> {
  const all = new Set<string>();
  const days = new Map<string, { item_id: string; day: string; dn: number }>();
  const deltas = new Map<string, { item_id: string; day: string; dn: number; fo: string; key: string; uses: number }>();
  for (const c of changes) {
    const id = String(c.item_id ?? "");
    const d = String(c.day ?? "").slice(0, 10);
    const n = okDayNum(d);
    // A day that is no real date: redo the item.
    if (n === null) {
      all.add(id);
      continue;
    }
    days.set(`${id}\u0000${d}`, { item_id: id, day: d, dn: n });
    if (c.row && c.row.uses) {
      const r = c.row;
      const key = [id, d, r.to_id, r.to_person, r.hub, r.from_hub].join("\u0000");
      const had = deltas.get(key);
      if (had) had.uses += r.uses;
      else deltas.set(key, { item_id: id, day: d, dn: n, fo: foOf(r), key, uses: r.uses });
    }
  }
  if (all.size) await refreshAll(db, [...all].sort());
  for (const [k, v] of days) if (all.has(v.item_id)) days.delete(k);
  for (const [k, v] of deltas) if (all.has(v.item_id) || !v.uses) deltas.delete(k);
  if (!days.size) return;

  // FOs whose day rows' uses changed: used the item that day before / now? (rows with uses <> 0, as ROW_OK).
  const pairs = new Map<string, { item_id: string; fo: string; day: string; dn: number; was: boolean; now: boolean; touched: boolean }>();
  if (deltas.size) {
    const rowDays = [...new Map([...deltas.values()].map((r) => [`${r.item_id}\u0000${r.day}`, r])).values()];
    const cur = await db.query<{ item_id: string; day: string; to_id: string; to_person: string; hub: string; from_hub: string; uses: number }>(
      `select f.item_id, f.day, f.to_id, f.to_person, f.hub, f.from_hub, f.uses
       from unnest($1::text[], $2::text[]) as ch(item_id, day) join fo_use_days f on f.day = ch.day and f.item_id = ch.item_id`,
      [rowDays.map((r) => r.item_id), rowDays.map((r) => r.day)],
    );
    const pair = (item_id: string, fo: string, day: string) => {
      const k = `${item_id}\u0000${fo}\u0000${day}`;
      let p = pairs.get(k);
      if (!p) pairs.set(k, (p = { item_id, fo, day, dn: dayNum(day), was: false, now: false, touched: false }));
      return p;
    };
    const seen = new Set<string>();
    for (const r of cur.rows) {
      const key = [r.item_id, r.day, r.to_id, r.to_person, r.hub, r.from_hub].join("\u0000");
      const du = deltas.get(key)?.uses ?? 0;
      const p = pair(r.item_id, foOf(r), r.day);
      if (Number(r.uses) !== 0) p.now = true;
      if (Number(r.uses) - du !== 0) p.was = true;
      seen.add(key);
    }
    // Rows gone since (deleted at uses = 0): their old uses were -du.
    for (const r of deltas.values()) {
      const p = pair(r.item_id, r.fo, r.day);
      p.touched = true;
      if (!seen.has(r.key)) p.was = true;
    }
  }
  const moved = [...pairs.values()].filter((p) => p.was !== p.now);

  // Each moved FO's next use of the item after the changed day (within GAP_MAX).
  const next = moved.length
    ? (
        await db.query<{ i: string; n: number | null }>(
          `select t.i, (
             select ${DAY_NUM_SQL("g.day")} from fo_use_days g
             where g.item_id = t.item_id and ${FO_SQL("g")} = t.fo and g.day > t.lo and g.day <= t.hi and ${ROW_OK("g")}
             order by g.item_id, ${FO_SQL("g")}, g.day limit 1) as n
           from unnest($1::text[], $2::text[], $3::text[], $4::text[]) with ordinality as t(item_id, fo, lo, hi, i)
           order by t.i`,
          [moved.map((p) => p.item_id), moved.map((p) => p.fo), moved.map((p) => p.day), moved.map((p) => dayText(p.dn + GAP_MAX))],
        )
      ).rows.map((r) => (r.n === null ? null : Number(r.n)))
    : [];

  // prev_d of the changed FOs' rows on the changed days, and of their next use's rows.
  const prev = new Map<string, [string, string, string]>();
  for (const p of pairs.values()) if (p.now && p.touched) prev.set(`${p.item_id}\u0000${p.fo}\u0000${p.day}`, [p.item_id, p.fo, p.day]);
  moved.forEach((p, i) => {
    const n = next[i];
    if (n !== null) prev.set(`${p.item_id}\u0000${p.fo}\u0000${dayText(n)}`, [p.item_id, p.fo, dayText(n)]);
  });
  if (prev.size) {
    const t = [...prev.values()];
    await db.query(
      `with t(item_id, fo, day) as (select * from unnest($1::text[], $2::text[], $3::text[])),
       r as (
         select f.ctid as row, f.item_id, t.fo, f.day, ${DAY_NUM_SQL("f.day")} as dn, f.prev_d
         from t join fo_use_days f on f.item_id = t.item_id and ${FO_SQL("f")} = t.fo and f.day = t.day
         where ${ROW_OK("f")}),
       want as (${PREV_WANT})
       update fo_use_days f set prev_d = w.pv from want w where f.ctid = w.row and w.prev_d is distinct from w.pv`,
      [t.map((x) => x[0]), t.map((x) => x[1]), t.map((x) => x[2])],
    );
  }

  // The spans each moved FO's part may change in, with its added days (left out of "before") and removed
  // days (put back) near each.
  const byPair = new Map<string, { added: string[]; removed: number[] }>();
  for (const p of moved) {
    const k = `${p.item_id}\u0000${p.fo}`;
    let b = byPair.get(k);
    if (!b) byPair.set(k, (b = { added: [], removed: [] }));
    if (p.now) b.added.push(p.day);
    else b.removed.push(p.dn);
  }
  const parts = new Map<string, { item_id: string; fo: string; lvl: number; start: number; lo: string; hi: string; blo: string; xd: string[]; ya: number | null; yb: number | null }>();
  const addPart = (p: { item_id: string; fo: string }, lvl: number, start: number) => {
    const k = `${p.item_id}\u0000${p.fo}\u0000${lvl}\u0000${start}`;
    if (parts.has(k)) return;
    const b = byPair.get(`${p.item_id}\u0000${p.fo}`)!;
    const end = start + 2 ** lvl;
    const inSpan = b.removed.filter((y) => y >= start && y < end);
    const before = b.removed.filter((y) => y >= start - GAP_MAX && y < start);
    parts.set(k, {
      item_id: p.item_id,
      fo: p.fo,
      lvl,
      start,
      lo: dayText(start),
      hi: dayText(end),
      blo: dayText(Math.max(0, start - GAP_MAX)),
      xd: b.added,
      ya: inSpan.length ? Math.min(...inSpan) : null,
      yb: before.length ? Math.max(...before) : null,
    });
  };
  moved.forEach((p, i) => {
    const n = next[i];
    for (let l = 0; l <= MAX_LVL; l++) {
      addPart(p, l, p.dn - (p.dn % 2 ** l));
      if (n !== null && n - (n % 2 ** l) > p.dn) addPart(p, l, n - (n % 2 ** l));
    }
  });

  const sd = [...days.values()];
  // An FO's first / last day of use (text) passing `cond` (alias g, with pc).
  const look = (cond: string, dir: "" | " desc") =>
    `(select g.day from fo_use_days g
      where g.item_id = pc.item_id and ${FO_SQL("g")} = pc.fo and ${cond} and ${ROW_OK("g")}
      order by g.item_id${dir}, ${FO_SQL("g")}${dir}, g.day${dir} limit 1)`;
  // An FO's gap to span start `s` from its first use a in the span and its last use b before (see above).
  const gap = (s: string, a: string, b: string) => `case when ${a} is not null and ${b} is not null and ${a} - ${b} <= ${GAP_MAX} then ${s} - ${b} end`;
  await db.query(
    `with sd(item_id, day, dn) as (select * from unnest($1::text[], $2::text[], $3::int[])),
     -- Sums: each changed day's rows now minus its level-0 span, added to every span holding the day.
     nw as (
       select sd.item_id, sd.dn, coalesce(sum(f.uses), 0)::int as uses, coalesce(sum(f.secs), 0)::float8 as secs,
         coalesce(sum(f.open_n), 0)::int as open_n, coalesce(sum(f.open_s), 0)::float8 as open_s
       from sd left join fo_use_days f on f.day = sd.day and f.item_id = sd.item_id and ${ROW_OK("f")}
       group by 1, 2),
     sx as (
       select nw.item_id, l.lvl, nw.dn - mod(nw.dn, 1 << l.lvl) as start, sum(nw.uses - coalesce(s.uses, 0))::int as uses,
         sum(nw.secs - coalesce(s.secs, 0))::float8 as secs, sum(nw.open_n - coalesce(s.open_n, 0))::int as open_n,
         sum(nw.open_s - coalesce(s.open_s, 0))::float8 as open_s
       from nw left join fo_use_spans s on s.item_id = nw.item_id and s.lvl = 0 and s.start = nw.dn
       cross join generate_series(0, ${MAX_LVL}) as l(lvl)
       group by 1, 2, 3),
     -- FOs: their part of each span now (na, nb) and before (oa, ob: added days left out, removed days put back).
     pc as (
       select * from json_to_recordset($4::json)
         as t(item_id text, fo text, lvl int, start int, lo text, hi text, blo text, xd text[], ya int, yb int)),
     -- Now's first use in the span and last use before it (each looked up once: materialized).
     pn as materialized (
       select pc.*, ${look("g.day >= pc.lo and g.day < pc.hi", "")} as na, ${look("g.day >= pc.blo and g.day < pc.lo", " desc")} as nb
       from pc),
     -- "Before" differs from "now" only when now's first / last use is an added day: then look again without them.
     po as materialized (
       select pc.item_id, pc.lvl, pc.start, pc.na, pc.nb,
         case when pc.na is null or pc.na <> all(pc.xd) then pc.na
           else ${look("g.day > pc.na and g.day < pc.hi and g.day <> all(pc.xd)", "")} end as oa,
         case when pc.nb is null or pc.nb <> all(pc.xd) then pc.nb
           else ${look("g.day >= pc.blo and g.day < pc.nb and g.day <> all(pc.xd)", " desc")} end as ob, pc.ya, pc.yb
       from pn as pc),
     pv as (
       select q.item_id, q.lvl, q.start, q.na, q.oa, ${gap("q.start", "q.na", "q.nb")} as ng, ${gap("q.start", "q.oa", "q.ob")} as og
       from (
         select o.item_id, o.lvl, o.start, ${DAY_NUM_SQL("o.na")} as na, ${DAY_NUM_SQL("o.nb")} as nb,
           least(${DAY_NUM_SQL("o.oa")}, o.ya) as oa, greatest(${DAY_NUM_SQL("o.ob")}, o.yb) as ob
         from po o) q),
     px as (
       select item_id, lvl, start, sum((na is not null)::int - (oa is not null)::int)::int as pairs,
         coalesce(array_agg(ng) filter (where ng is not null), '{}') as ad,
         coalesce(array_agg(og) filter (where og is not null), '{}') as rm
       from pv group by 1, 2, 3),
     k as (select item_id, lvl, start from sx union select item_id, lvl, start from px),
     fin as (
       select k.item_id, k.lvl, k.start,
         coalesce(s.item_type, (select f.item_type from fo_use_days f where f.item_id = k.item_id limit 1), '') as t,
         coalesce(s.uses, 0) + coalesce(sx.uses, 0) as uses, coalesce(s.secs, 0) + coalesce(sx.secs, 0) as secs,
         coalesce(s.open_n, 0) + coalesce(sx.open_n, 0) as open_n, coalesce(s.open_s, 0) + coalesce(sx.open_s, 0) as open_s,
         coalesce(s.pairs, 0) + coalesce(px.pairs, 0) as pairs,
         (select coalesce(array_agg(v order by v), '{}') from (
            select v from (select v, row_number() over (partition by v) as j from unnest(coalesce(s.gaps, '{}')) as v) o
            where o.j > (select count(*) from unnest(coalesce(px.rm, '{}')) as r where r = o.v)
            union all select unnest(coalesce(px.ad, '{}'))) z)::int2[] as gaps
       from k left join sx using (item_id, lvl, start) left join px using (item_id, lvl, start)
       left join fo_use_spans s on s.item_id = k.item_id and s.lvl = k.lvl and s.start = k.start),
     gone as (
       delete from fo_use_spans s using fin where s.item_id = fin.item_id and s.lvl = fin.lvl and s.start = fin.start and fin.pairs <= 0)
     insert into fo_use_spans as s (item_id, lvl, start, item_type, uses, secs, open_n, open_s, pairs, gaps)
     select item_id, lvl, start, t, uses, secs, open_n, open_s, pairs, gaps from fin where pairs > 0 order by item_id, lvl, start
     on conflict (item_id, lvl, start) do update set item_type = excluded.item_type, uses = excluded.uses,
       secs = excluded.secs, open_n = excluded.open_n, open_s = excluded.open_s, pairs = excluded.pairs, gaps = excluded.gaps
     where (s.item_type, s.uses, s.secs, s.open_n, s.open_s, s.pairs, s.gaps)
       is distinct from (excluded.item_type, excluded.uses, excluded.secs, excluded.open_n, excluded.open_s, excluded.pairs, excluded.gaps)`,
    [sd.map((d) => d.item_id), sd.map((d) => d.day), sd.map((d) => d.dn), JSON.stringify([...parts.values()])],
  );
}

/** Only rows with a real date, and still in use. */
const ROW_OK = (f: string) => `${f}.uses <> 0 and ${DAY_OK_SQL(`${f}.day`)}`;

/**
 * Each row of CTE `r` (row, item_id, fo, day, dn, prev_d): its pair's previous day of use (pv), within
 * GAP_MAX: one backwards step on the (item, FO, day) index.
 */
const PREV_WANT = `
  select r.row, r.prev_d, (
    select ${DAY_NUM_SQL("g.day")} from fo_use_days g
    where g.item_id = r.item_id and ${FO_SQL("g")} = r.fo and g.day < r.day
      and g.day >= to_char(date '1970-01-01' + (r.dn - ${GAP_MAX}), 'YYYY-MM-DD') and ${ROW_OK("g")}
    order by g.item_id desc, ${FO_SQL("g")} desc, g.day desc limit 1) as pv
  from r`;

/** Whole items: prev_d of all their rows (one pass in day order), then all their spans. */
async function refreshAll(db: PoolClient, ids: string[]): Promise<void> {
  await db.query(
    `with r as (
       select f.ctid as row, f.item_id, ${FO_SQL("f")} as fo, ${DAY_NUM_SQL("f.day")} as dn, f.prev_d
       from fo_use_days f where f.item_id = any($1) and ${ROW_OK("f")}),
     pd as (
       select item_id, fo, dn, lag(dn) over (partition by item_id, fo order by dn) as p
       from (select distinct item_id, fo, dn from r) x),
     want as (
       select r.row, case when r.dn - pd.p <= ${GAP_MAX} then pd.p end as pv, r.prev_d
       from r join pd using (item_id, fo, dn))
     update fo_use_days f set prev_d = w.pv from want w where f.ctid = w.row and w.prev_d is distinct from w.pv`,
    [ids],
  );
  await writeSpans(db, "unnest($1::text[]) as ch(item_id)", "true", "true", [ids]);
}

/**
 * Of the items `ids`, those whose prev_d or fo_use_spans rows differ from the same worked out afresh from their
 * day rows (as refreshAll would write them). Read only, in one statement (one snapshot: saves change an item's day
 * rows and its spans in one transaction, so the comparison is exact without locks). Float sums (secs, open_s) kept
 * by differences may differ from a fresh sum in the last bits: those count as equal.
 */
export async function spansDiffer(db: Pick<PoolClient, "query">, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const near = (a: string, b: string) => `abs(${a} - ${b}) <= 1e-6 * greatest(1, abs(${a}), abs(${b}))`;
  const res = await db.query<{ item_id: string }>(
    `with r as materialized (
       select f.item_id, ${FO_SQL("f")} as fo, ${DAY_NUM_SQL("f.day")} as dn, f.prev_d, f.item_type, f.uses, f.secs, f.open_n, f.open_s
       from fo_use_days f where f.item_id = any($1::text[]) and ${ROW_OK("f")}),
     pd as (
       select item_id, fo, dn, lag(dn) over (partition by item_id, fo order by dn) as p
       from (select distinct item_id, fo, dn from r) x),
     rr as (
       select r.*, case when r.dn - pd.p <= ${GAP_MAX} then pd.p end as pv from r join pd using (item_id, fo, dn)),
     u as (
       select rr.*, l.lvl, rr.dn - mod(rr.dn, 1 << l.lvl) as start from rr cross join generate_series(0, ${MAX_LVL}) as l(lvl)),
     pf as (
       select item_id, lvl, start, fo, max(item_type) as t, sum(uses) as uses, sum(secs) as secs, sum(open_n) as open_n,
         sum(open_s) as open_s, max(start - pv) filter (where pv < start) as g
       from u group by 1, 2, 3, 4),
     want as (
       select s.item_id, s.lvl, s.start, max(s.t) as t, sum(s.uses)::int as uses, sum(s.secs)::float8 as secs,
         sum(s.open_n)::int as open_n, sum(s.open_s)::float8 as open_s, count(*)::int as pairs,
         coalesce(array_agg(s.g order by s.g) filter (where s.g <= ${GAP_MAX}), '{}')::int2[] as gaps
       from pf s group by 1, 2, 3),
     have as (select * from fo_use_spans where item_id = any($1::text[]))
     select item_id from rr where prev_d is distinct from pv
     union
     select coalesce(w.item_id, h.item_id) from want w full join have h using (item_id, lvl, start)
     where w.item_id is null or h.item_id is null or w.t <> h.item_type or w.uses <> h.uses or w.open_n <> h.open_n
       or w.pairs <> h.pairs or w.gaps <> h.gaps or not ${near("w.secs", "h.secs")} or not ${near("w.open_s", "h.open_s")}
     order by 1`,
    [ids],
  );
  return res.rows.map((r) => r.item_id);
}

/**
 * Recompute the spans of items `ch` (a FROM item with item_id) whose start / lvl pass `keep` (alias s, with
 * ch), from their day rows passing `rows` (alias f, with ch): spans to keep must lie within those rows' days.
 */
async function writeSpans(db: PoolClient, ch: string, rows: string, keep: string, params: unknown[]): Promise<void> {
  await db.query(
    `with r as (
       select f.item_id, ${FO_SQL("f")} as fo, ${DAY_NUM_SQL("f.day")} as dn, f.prev_d, f.item_type, f.uses, f.secs, f.open_n, f.open_s
       from ${ch} join fo_use_days f on f.item_id = ch.item_id and ${rows}
       where ${ROW_OK("f")}),
     u as (
       select r.*, l.lvl, r.dn - mod(r.dn, 1 << l.lvl) as start from r cross join generate_series(0, ${MAX_LVL}) as l(lvl)),
     pf as (
       select item_id, lvl, start, fo, max(item_type) as t, sum(uses) as uses, sum(secs) as secs, sum(open_n) as open_n,
         sum(open_s) as open_s, max(start - prev_d) filter (where prev_d < start) as g
       from u group by 1, 2, 3, 4),
     want as (
       select s.item_id, s.lvl, s.start, max(s.t) as t, sum(s.uses)::int as uses, sum(s.secs)::float8 as secs,
         sum(s.open_n)::int as open_n, sum(s.open_s)::float8 as open_s, count(*)::int as pairs,
         coalesce(array_agg(s.g order by s.g) filter (where s.g <= ${GAP_MAX}), '{}')::int2[] as gaps
       from pf s join ${ch} on ch.item_id = s.item_id where ${keep} group by 1, 2, 3),
     gone as (
       delete from fo_use_spans s using ${ch} where s.item_id = ch.item_id and ${keep}
         and not exists (select 1 from want w where w.item_id = s.item_id and w.lvl = s.lvl and w.start = s.start))
     insert into fo_use_spans as s (item_id, lvl, start, item_type, uses, secs, open_n, open_s, pairs, gaps)
     select item_id, lvl, start, t, uses, secs, open_n, open_s, pairs, gaps from want order by item_id, lvl, start
     on conflict (item_id, lvl, start) do update set item_type = excluded.item_type, uses = excluded.uses,
       secs = excluded.secs, open_n = excluded.open_n, open_s = excluded.open_s, pairs = excluded.pairs, gaps = excluded.gaps
     where (s.item_type, s.uses, s.secs, s.open_n, s.open_s, s.pairs, s.gaps)
       is distinct from (excluded.item_type, excluded.uses, excluded.secs, excluded.open_n, excluded.open_s, excluded.pairs, excluded.gaps)`,
    params,
  );
}
