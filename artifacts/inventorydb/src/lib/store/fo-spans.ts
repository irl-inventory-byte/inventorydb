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
 * Kept by the app under the per-item locks, right after the item's day rows change (refreshFo), from those day
 * rows: for changed days d0 to d1, the prev_d of the item's rows in [d0, d1 + GAP_MAX] and the spans
 * overlapping them. A rebuild sets everything up for all items (FoCheckouts).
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

/** An item and a day (YYYY-MM-DD) whose day rows changed; '' = all of them. */
export interface SpanChange {
  item_id: string;
  day: string;
}

/**
 * Bring prev_d of the items' day rows and their fo_use_spans rows up to date with their day rows, from each
 * item's earliest to GAP_MAX days after its latest changed day. Call with the items locked (lockItems), after their day rows changed (and
 * rows with uses = 0 were removed), in the same transaction.
 */
export async function refreshSpans(db: PoolClient, changes: SpanChange[]): Promise<void> {
  // Per item: [first, last] changed day number, or null = all (a day that is no real date: redo the item).
  const span = new Map<string, [number, number] | null>();
  for (const c of changes) {
    const d = String(c.day ?? "").slice(0, 10);
    const n = DAY_RE.test(d) && dayText(dayNum(d)) === d && dayNum(d) >= 0 ? dayNum(d) : null;
    const had = span.get(c.item_id);
    if (had === null) continue;
    if (n === null) span.set(c.item_id, null);
    else span.set(c.item_id, had ? [Math.min(had[0], n), Math.max(had[1], n)] : [n, n]);
  }
  const ids = [...span.keys()].sort();
  const all = ids.filter((id) => span.get(id) === null);
  const some = ids.filter((id) => span.get(id));
  if (all.length) await refreshAll(db, all);
  if (some.length) {
    await refreshFrom(db, some, some.map((id) => span.get(id)![0]), some.map((id) => span.get(id)![1]));
  }
}

/** Only rows with a real date, and still in use. */
const ROW_OK = (f: string) => `${f}.uses <> 0 and ${DAY_OK_SQL(`${f}.day`)}`;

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

/** Per item, days d0 to d1 changed: prev_d of the rows in [d0, d1 + GAP_MAX], then the spans overlapping them. */
async function refreshFrom(db: PoolClient, ids: string[], d0: number[], d1: number[]): Promise<void> {
  const top = 2 ** MAX_LVL;
  const lo = d0.map((d) => dayText(d));
  const hi = d1.map((d) => dayText(d + GAP_MAX + 1));
  // Each row's previous day of the same pair: one backwards step on the (item, FO, day) index.
  await db.query(
    `with ch(item_id, lo, hi) as (select * from unnest($1::text[], $2::text[], $3::text[])),
     r as (
       select f.ctid as row, f.item_id, ${FO_SQL("f")} as fo, f.day, ${DAY_NUM_SQL("f.day")} as dn, f.prev_d
       from ch join fo_use_days f on f.item_id = ch.item_id and f.day >= ch.lo and f.day < ch.hi
       where ${ROW_OK("f")}),
     want as (
       select r.row, r.prev_d, (
         select ${DAY_NUM_SQL("g.day")} from fo_use_days g
         where g.item_id = r.item_id and ${FO_SQL("g")} = r.fo and g.day < r.day
           and g.day >= to_char(date '1970-01-01' + (r.dn - ${GAP_MAX}), 'YYYY-MM-DD') and ${ROW_OK("g")}
         order by g.item_id desc, ${FO_SQL("g")} desc, g.day desc limit 1) as pv
       from r)
     update fo_use_days f set prev_d = w.pv from want w where f.ctid = w.row and w.prev_d is distinct from w.pv`,
    [ids, lo, hi],
  );
  // Spans overlapping [d0, d1 + GAP_MAX], worked out from the rows of the longest spans around them.
  const rlo = d0.map((d) => dayText(Math.floor(d / top) * top));
  const rhi = d1.map((d) => dayText((Math.floor((d + GAP_MAX) / top) + 1) * top));
  await writeSpans(
    db,
    "unnest($1::text[], $2::int[], $3::int[], $4::text[], $5::text[]) as ch(item_id, d0, d1, rlo, rhi)",
    "f.day >= ch.rlo and f.day < ch.rhi",
    `s.start + (1 << s.lvl) > ch.d0 and s.start <= ch.d1 + ${GAP_MAX}`,
    [ids, d0, d1, rlo, rhi],
  );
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
