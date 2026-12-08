// Shared by the DB tests that time saves while kept-table rebuilds run (test-rebuild-fail.mts,
// test-rebuild-kill.mts, test-rebuild-saves.mts, test-totals-kill.mts).
//
// Why a plain "no save over 2 s" check is not enough: measured on the shared test database, saves during
// rebuilds usually take ~40–70 ms (median) and at most ~0.7–1.5 s. The slow ones are a save queued behind a
// rebuild piece that holds saves (`lock table events, items in share mode`) while the piece itself waits on the
// disk (DataFileWrite/Extend, WALWrite, WALSync on commit); those piece holds ran 0.1–0.9 s. Now and then the
// disk stalls longer and one save goes past 2 s (2.5 s seen) with nothing in the app holding it any longer
// than usual. So the checks below separate the two:
//  - a hard limit no save may pass (a hold that never ends, e.g. a cut-short rebuild leaving its transaction
//    open, blows through it);
//  - saves over the usual bound are grouped into "slow moments" (overlapping slow saves are one moment: an
//    environment stall hits the saves in flight together); one such moment per scenario is tolerated, a second
//    means pieces keep holding saves too long. Every slow moment is printed with the rebuild holds that
//    overlapped it (which table's rebuild, how long, what it was waiting on), so a failure says where the wait
//    came from.
// The holds are watched from a connection of its own (not the app's pool), polling pg_locks every ~25 ms. A
// "hold" is any granted lock on events or items in a mode that conflicts with a save's ROW EXCLUSIVE lock
// (SHARE, SHARE ROW EXCLUSIVE, EXCLUSIVE, ACCESS EXCLUSIVE), not just holdingSaves' SHARE lock on events: a
// rebuild that started holding saves another way (items only, or a stronger mode) must still show up next to
// the slow moments it caused, rather than leaving them at "none seen". Holds that are not holdingSaves' usual
// pair of SHARE locks say which locks they held.
//
// test-rebuilds-together.mts uses the same grouping for page reads (assertReadWaits): a shared-disk stall during
// a rebuild piece slows one round of page reads just as it slows one save. There the watcher also records the
// rebuilds' transactions that do not hold saves (HoldWatcher's `rebuildWork`), since a page read waits on the
// disk or the pool rather than on the save lock, and each slow moment is printed with what they were waiting on.
import pg from "pg";
import { advisoryKeySql } from "./advisory-key";
import { readEnvNumber } from "../src/lib/env-number";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";

export interface TimedSave {
  kind: string;
  /** performance.now() when the save started. */
  start: number;
  ms: number;
}

/**
 * Lock modes on events / items that conflict with a save's ROW EXCLUSIVE lock: a transaction holding any of
 * them on either table holds saves.
 */
export const SAVE_BLOCKING_MODES = ["ShareLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"] as const;
/** What holdingSaves takes (`lock table events, items in share mode`); other lock sets are named in describeHold. */
const USUAL_LOCKS = ["events ShareLock", "items ShareLock"];

/** One transaction that held saves (a save-blocking lock on events or items), as seen by the watcher. */
export interface Hold {
  /** Which rebuild (REBUILD_LOCKS key name), or "" if the holder held no rebuild key. */
  rebuild: string;
  pid: number;
  /** performance.now() bounds (start from the server's xact_start age at first sight). */
  from: number;
  to: number;
  /** Wait events seen while holding, with how many samples each (blank = running). */
  waits: Map<string, number>;
  /** Seen holding saves (a save-blocking lock on events or items); false only for rebuild work recorded with `rebuildWork`. */
  holdsSaves: boolean;
  /** The save-blocking locks seen, as "<table> <mode>" (e.g. "items ExclusiveLock"). */
  locks: Set<string>;
}

/**
 * Rebuild key names by key, as the text of the signed bigint the key was taken with. A single-bigint advisory
 * key shows in pg_locks as classid (high 32 bits) and objid (low 32 bits) with objsubid = 1, the same for a
 * session lock (pg_advisory_lock) as for a transaction lock (pg_advisory_xact_lock); the watcher puts the two
 * halves back together, so a key above 2^32 (or a negative one) is named too.
 */
function keyNames(keys: Record<string, number | bigint>): Map<string, string> {
  return new Map(Object.entries(keys).map(([name, key]) => [BigInt.asIntN(64, BigInt(key)).toString(), name]));
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

export class HoldWatcher {
  private client: pg.Client;
  private holds = new Map<string, Hold>();
  private running = false;
  private loop: Promise<void> | null = null;
  private readonly keyNames: Map<string, string>;

  /**
   * `rebuildWork`: also record every transaction of a session holding a rebuild key (REBUILD_LOCKS), whether or
   * not it holds saves, so slow page reads can be matched with what the rebuilds were doing.
   * `keys`: the rebuild keys to name holds by (default REBUILD_LOCKS; tests pass others).
   */
  constructor(
    url: string,
    private readonly opts: { rebuildWork?: boolean; keys?: Record<string, number | bigint> } = {},
  ) {
    this.keyNames = keyNames(opts.keys ?? REBUILD_LOCKS);
    this.client = new pg.Client({ connectionString: url });
    this.client.on("error", (err) => console.error("[hold watcher] connection error:", err.message));
  }

  async start(): Promise<void> {
    await this.client.connect();
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        await this.sample().catch((err) => console.error("[hold watcher] sample failed:", err.message));
        await sleep(25);
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    await this.client.end().catch(() => undefined);
  }

  /** Forget the holds seen so far (one scenario's holds at a time). */
  reset(): void {
    this.holds.clear();
  }

  list(): Hold[] {
    return [...this.holds.values()];
  }

  private async sample(): Promise<void> {
    const t = performance.now();
    const { rows } = await this.client.query<{
      pid: number; xs: string; ms: number; we: string; key: string | null; locks: string[];
    }>(
      `select a.pid, a.xact_start::text as xs, (extract(epoch from now() - a.xact_start) * 1000)::float8 as ms,
              coalesce(a.wait_event_type || ':' || a.wait_event, '') as we, k.key, s.locks
       from pg_stat_activity a
       cross join lateral (select coalesce(array_agg(c.relname || ' ' || l.mode order by c.relname, l.mode), '{}') as locks
         from pg_locks l join pg_class c on c.oid = l.relation
         where l.pid = a.pid and l.locktype = 'relation' and l.granted and l.mode = any($3::text[])
           and l.database = (select oid from pg_database where datname = current_database())
           and l.relation in ('events'::regclass, 'items'::regclass)) s
       cross join lateral (select (
         select kk.key from pg_locks k
         cross join lateral (select ${advisoryKeySql("k")}::text as key) kk
         where k.pid = a.pid and k.locktype = 'advisory' and k.granted and k.objsubid = 1
           and kk.key = any($1::text[]) limit 1) as key) k
       where a.datname = current_database() and a.xact_start is not null and a.pid <> pg_backend_pid()
         and (cardinality(s.locks) > 0 or ($2::bool and k.key is not null))`,
      [[...this.keyNames.keys()], !!this.opts.rebuildWork, SAVE_BLOCKING_MODES],
    );
    for (const r of rows) {
      const id = `${r.pid}@${r.xs}`;
      let h = this.holds.get(id);
      if (!h) {
        h = { rebuild: this.keyNames.get(r.key ?? "") ?? "", pid: r.pid, from: t - r.ms, to: t, waits: new Map(), holdsSaves: false, locks: new Set() };
        this.holds.set(id, h);
      }
      // A key taken per transaction (pg_advisory_xact_lock) may come after the save-blocking lock, so name the
      // hold once any sample sees its key.
      if (!h.rebuild && r.key) h.rebuild = this.keyNames.get(r.key) ?? "";
      if (r.locks.length) h.holdsSaves = true;
      for (const l of r.locks) h.locks.add(l);
      h.to = t;
      h.waits.set(r.we, (h.waits.get(r.we) ?? 0) + 1);
    }
  }
}

const holdMs = (h: Hold) => h.to - h.from;
export function describeHold(h: Hold): string {
  const waits = [...h.waits].sort((x, y) => y[1] - x[1]).map(([w, n]) => `${w || "running"}×${n}`).join(" ");
  const what = h.holdsSaves ? "held saves" : "worked (not holding saves)";
  const locks = [...h.locks].sort();
  const usual = !locks.length || (locks.length === USUAL_LOCKS.length && locks.every((l, i) => l === USUAL_LOCKS[i]));
  const via = usual ? "" : ` via ${locks.join(" + ")}`;
  return `${h.rebuild || "(no rebuild key)"} ${what}${via} ${Math.round(holdMs(h))} ms (${waits})`;
}

export function longestHold(holds: Hold[]): Hold | null {
  return holds.reduce<Hold | null>((w, h) => (!w || holdMs(h) > holdMs(w) ? h : w), null);
}

/**
 * Reads one save-time limit from the environment: unset or blank gives `fallback`; anything else must be a
 * plain non-negative number (a whole number when `whole`). A typo like `5s` would otherwise become NaN, every
 * comparison against NaN is false, and the save-time checks would pass however long saves waited, so it stops
 * the run instead.
 */
export function readLimit(name: string, raw: string | undefined, fallback: number, whole = false): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0 || (whole && !Number.isInteger(n))) {
    throw new Error(
      `${name}=${JSON.stringify(raw)} is not a valid save-time limit: expected ${
        whole ? "a whole number of 0 or more" : "a number of milliseconds, 0 or more"
      } (e.g. ${name}=${fallback}), or leave it unset for the default ${fallback}`,
    );
  }
  return n;
}

/** Above these, the save-time checks barely check anything; see checkLimits. */
export const LIMIT_CEILINGS = {
  /** A hard limit over 30 s lets a save sit behind a stuck rebuild hold for half a minute unnoticed. */
  limitMs: 30_000,
  /** More than this many tolerated slow moments and pieces holding saves too long, over and over, still pass. */
  momentsAllowed: 3,
};

/** The opt-in variable that lets limits go past LIMIT_CEILINGS on purpose. */
export const LOOSE_LIMITS_VAR = "TEST_SAVE_LIMITS_LOOSE";

/**
 * Reads the opt-in for limits past LIMIT_CEILINGS: unset or blank is no, `1` is yes, anything else stops the run
 * (so `0`, `false` or a typo is never read as a yes, nor silently as a no).
 */
export function readLooseOptIn(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  if (raw.trim() === "1") return true;
  throw new Error(
    `${LOOSE_LIMITS_VAR}=${JSON.stringify(raw)} is not valid: set it to 1 to allow save-time limits past the ` +
      `usual ceilings on purpose, or leave it unset`,
  );
}

/**
 * Refuses limits that contradict each other or are loosened so far that the checks can effectively never fail.
 *  - With the "slow" bound at or above the hard limit, any save slow enough to count as a slow moment has already
 *    failed the hard limit, so the slow-moment check could never catch anything and would silently do nothing.
 *  - A hard limit over LIMIT_CEILINGS.limitMs or more than LIMIT_CEILINGS.momentsAllowed slow moments (say, left
 *    behind after loosening a limit to get past one flaky night) stops the run unless `loose` (the
 *    TEST_SAVE_LIMITS_LOOSE=1 opt-in) says the loosening is intended.
 */
export function checkLimits<T extends { boundMs: number; limitMs: number; momentsAllowed?: number }>(
  limits: T,
  loose = false,
): T {
  if (limits.boundMs >= limits.limitMs) {
    throw new Error(
      `TEST_SAVE_BOUND_MS=${limits.boundMs} must be below TEST_SAVE_LIMIT_MS=${limits.limitMs}: a save over the ` +
        `slow bound would already be over the hard limit, so the slow-moment check could never catch anything ` +
        `(lower TEST_SAVE_BOUND_MS or raise TEST_SAVE_LIMIT_MS; defaults are 2000 and 5000)`,
    );
  }
  if (loose) return limits;
  const optIn = `set ${LOOSE_LIMITS_VAR}=1 if this loosening is intended`;
  if (limits.limitMs > LIMIT_CEILINGS.limitMs) {
    throw new Error(
      `TEST_SAVE_LIMIT_MS=${limits.limitMs} is over the ${LIMIT_CEILINGS.limitMs} ms ceiling: a save could wait that ` +
        `long behind a stuck rebuild and the run would still pass (default 5000; ${optIn})`,
    );
  }
  if (limits.momentsAllowed !== undefined && limits.momentsAllowed > LIMIT_CEILINGS.momentsAllowed) {
    throw new Error(
      `TEST_SLOW_MOMENTS=${limits.momentsAllowed} is over the ceiling of ${LIMIT_CEILINGS.momentsAllowed}: rebuild ` +
        `pieces could keep holding saves too long and the run would still pass (default 1; ${optIn})`,
    );
  }
  return limits;
}

/** True when TEST_SAVE_LIMITS_LOOSE=1 lets SAVE_LIMITS go past LIMIT_CEILINGS. */
export const LOOSE_LIMITS = readLooseOptIn(process.env[LOOSE_LIMITS_VAR]);

/** The save-time limits used when no env override is set. */
export const SAVE_LIMIT_DEFAULTS = { boundMs: 2000, limitMs: 5000, momentsAllowed: 1 } as const;

/**
 * The save-time limits every rebuild test uses (env overrides: TEST_SAVE_BOUND_MS, TEST_SAVE_LIMIT_MS,
 * TEST_SLOW_MOMENTS; past LIMIT_CEILINGS only with TEST_SAVE_LIMITS_LOOSE=1).
 */
export const SAVE_LIMITS = checkLimits(
  {
    /** Saves over this are "slow"; overlapping slow saves are one slow moment. */
    boundMs: readLimit("TEST_SAVE_BOUND_MS", process.env.TEST_SAVE_BOUND_MS, SAVE_LIMIT_DEFAULTS.boundMs),
    /** No save may take longer than this, ever. */
    limitMs: readLimit("TEST_SAVE_LIMIT_MS", process.env.TEST_SAVE_LIMIT_MS, SAVE_LIMIT_DEFAULTS.limitMs),
    /** Slow moments tolerated per scenario. */
    momentsAllowed: readLimit("TEST_SLOW_MOMENTS", process.env.TEST_SLOW_MOMENTS, SAVE_LIMIT_DEFAULTS.momentsAllowed, true),
  },
  LOOSE_LIMITS,
);

/**
 * How long the rebuild save-time tests (test-rebuild-saves.mts, test-rebuild-kill.mts, test-rebuild-fail.mts,
 * test-rebuild-final-fail.mts, test-totals-kill.mts) wait for a phase of a scenario (a rebuild to reach a piece,
 * to finish, a killed backend to go away, the other rebuilds to catch up) before giving up on it. Saves themselves
 * are never given a timeout: each is awaited however long it takes and its time goes to assertSaveWaits.
 * checkSaveTimeouts keeps this above the hard limit; test-save-waits.mts checks those tests use nothing else.
 */
export const SAVE_PHASE_WAIT_MS = 120_000;

/**
 * Refuses a hard save limit the tests' own waits would cut short: a phase waiting on rebuilds that queue behind a
 * save held for SAVE_PHASE_WAIT_MS gives up (failing as "timed out waiting") before that save ends, so a save
 * limit at or past it could never be what catches the held save, and the run would never say a save waited too long.
 */
export function checkSaveTimeouts<T extends { limitMs: number }>(limits: T): T {
  if (limits.limitMs >= SAVE_PHASE_WAIT_MS) {
    throw new Error(
      `TEST_SAVE_LIMIT_MS=${limits.limitMs} must be below ${SAVE_PHASE_WAIT_MS} (SAVE_PHASE_WAIT_MS): the rebuild ` +
        `save-time tests give up waiting for a rebuild phase after ${SAVE_PHASE_WAIT_MS} ms, so a save held that long ` +
        `would end the run as a phase timeout before the hard limit could catch it (lower TEST_SAVE_LIMIT_MS; default ` +
        `${SAVE_LIMIT_DEFAULTS.limitMs})`,
    );
  }
  return limits;
}
checkSaveTimeouts(SAVE_LIMITS);

/**
 * The timings of test-hold-slow-save.mts, which checks that a save made while a rebuild step waits for a slow save
 * goes straight through instead of queueing behind it. They cannot come from SAVE_LIMITS: its slow bound (2000 ms)
 * is longer than the whole slow save, so a save that queued behind it would still pass. checkHoldSlowSave keeps the
 * save bound below the shortest wait a queued save would show, so the check can always fail when it should.
 * test-save-waits.mts checks that script (and the load-test scripts, which only log save times and judge nothing)
 * uses no time limits of its own.
 */
export function checkHoldSlowSave<T extends { slowMs: number; reachByMs: number; saveBoundMs: number }>(t: T): T {
  if (!(t.reachByMs < t.slowMs)) {
    throw new Error(`HOLD_SLOW_SAVE.reachByMs=${t.reachByMs} must be below slowMs=${t.slowMs}: the save must start while the slow save is still in flight`);
  }
  if (!(t.saveBoundMs > 0 && t.saveBoundMs < t.slowMs - t.reachByMs)) {
    throw new Error(
      `HOLD_SLOW_SAVE.saveBoundMs=${t.saveBoundMs} must be above 0 and below slowMs - reachByMs = ${t.slowMs - t.reachByMs}: ` +
        `a save queued behind the slow save waits at least that long, so a larger bound would let it pass`,
    );
  }
  return t;
}
export const HOLD_SLOW_SAVE = checkHoldSlowSave({
  /** How long the stand-in slow save keeps events and items locked for writing. */
  slowMs: 1500,
  /** The rebuild's held step must be waiting for the slow save by then (counted from the slow save's start). */
  reachByMs: 1000,
  /** The save made meanwhile must finish within this; queued behind the slow save it would take ≥ slowMs - reachByMs. */
  saveBoundMs: 400,
});

/**
 * One line naming the save-time limits in use, for the top of a test run's log. Any value that differs from the
 * default is marked with the variable that set it and the default, so a run with loosened limits never looks
 * like one at the defaults (a relaxed value left in the environment could otherwise hide real slowdowns).
 */
export function describeSaveLimits(limits: { boundMs: number; limitMs: number; momentsAllowed: number } = SAVE_LIMITS): string {
  const part = (label: string, key: keyof typeof SAVE_LIMIT_DEFAULTS, env: string, unit: string) => {
    const value = limits[key];
    const def = SAVE_LIMIT_DEFAULTS[key];
    return value === def
      ? `${label} ${value}${unit}`
      : `${label} ${value}${unit} [CHANGED by ${env}; default ${def}${unit}]`;
  };
  const parts = [
    part("slow bound", "boundMs", "TEST_SAVE_BOUND_MS", " ms"),
    part("hard limit", "limitMs", "TEST_SAVE_LIMIT_MS", " ms"),
    part("slow moments allowed", "momentsAllowed", "TEST_SLOW_MOMENTS", ""),
  ];
  const changed = (Object.keys(SAVE_LIMIT_DEFAULTS) as (keyof typeof SAVE_LIMIT_DEFAULTS)[])
    .filter((k) => limits[k] !== SAVE_LIMIT_DEFAULTS[k]).length;
  return `save-time limits: ${parts.join(", ")} (${changed ? `${changed} changed from the defaults` : "all defaults"})`;
}
if (
  LOOSE_LIMITS &&
  (SAVE_LIMITS.limitMs > LIMIT_CEILINGS.limitMs || SAVE_LIMITS.momentsAllowed > LIMIT_CEILINGS.momentsAllowed)
) {
  console.warn(
    `WARNING: save-time limits loosened past the usual ceilings (${LOOSE_LIMITS_VAR}=1): ` +
      `TEST_SAVE_LIMIT_MS=${SAVE_LIMITS.limitMs} (ceiling ${LIMIT_CEILINGS.limitMs}), ` +
      `TEST_SLOW_MOMENTS=${SAVE_LIMITS.momentsAllowed} (ceiling ${LIMIT_CEILINGS.momentsAllowed}); ` +
      `these checks will miss save waits they normally catch`,
  );
}


/**
 * Prints every slow moment (with the rebuild holds behind it) and fails if a save went past the hard limit or
 * saves were slow at more than the allowed number of separate moments. `label` names the scenario in messages.
 */
export function assertSaveWaits(saves: TimedSave[], holds: Hold[], label: string): void {
  const { boundMs, limitMs, momentsAllowed } = SAVE_LIMITS;
  if (!saves.length) return;
  const worst = saves.reduce((w, s) => (s.ms > w.ms ? s : w));
  const moments = slowMoments(saves, holds, boundMs);
  for (const m of moments) console.log(`     ${SLOW_MOMENT_TAG} (over ${boundMs} ms; ${label}): ${m.text}`);
  if (worst.ms > limitMs) {
    throw new Error(
      `a save (${worst.kind}) waited ${Math.round(worst.ms)} ms (limit ${limitMs} ms; ${label}): ` +
        (moments.find((m) => m.saves.includes(worst))?.text ?? ""),
    );
  }
  if (moments.length > momentsAllowed) {
    throw new Error(
      `saves went over ${boundMs} ms at ${moments.length} separate moments (at most ${momentsAllowed}; ${label}):\n  ` +
        moments.map((m) => m.text).join("\n  "),
    );
  }
}

/** Every printed slow moment line starts with this (scripts/run-db-tests.mts collects them; keep in step with parseSlowMoment). */
export const SLOW_MOMENT_TAG = "slow moment";

export interface ParsedSlowMoment {
  /** The scenario label the test passed to assertSaveWaits. */
  scenario: string;
  /** Longest save in the moment, ms. */
  saveMs: number;
  /** Rebuild transactions that overlapped the moment (describeHold); holdsSaves false = worked without holding saves. */
  holds: { rebuild: string; holdsSaves: boolean; ms: number }[];
}

/** Reads back a line printed by assertSaveWaits; null for any other line. */
export function parseSlowMoment(line: string): ParsedSlowMoment | null {
  const m = new RegExp(`${SLOW_MOMENT_TAG} \\(over \\d+ ms; (.*?)\\): (.*)$`).exec(line);
  if (!m) return null;
  const [savesPart, holdsPart = ""] = m[2].split("; overlapping holds: ");
  const saveMs = Math.max(0, ...[...savesPart.matchAll(/ (\d+) ms(?:,|$)/g)].map((x) => Number(x[1])));
  const holds = [
    ...holdsPart.matchAll(/(?:^|; )(\S+|\(no rebuild key\)) (held saves|worked \(not holding saves\)) (\d+) ms/g),
  ].map((x) => ({ rebuild: x[1], holdsSaves: x[2] === "held saves", ms: Number(x[3]) }));
  return { scenario: m[1], saveMs, holds };
}

/**
 * Saves over `boundMs` (one bound for all, or each one's own), grouped into moments of overlapping saves, each with
 * the holds that overlapped it. A slow save starting within `gapMs` after a moment ends joins that moment (page
 * reads come in back-to-back rounds, so one stall spans rounds that never overlap).
 */
export function slowMoments(saves: TimedSave[], holds: Hold[], boundMs: number | ((s: TimedSave) => number), gapMs = 0) {
  const boundOf = typeof boundMs === "number" ? () => boundMs : boundMs;
  const slow = saves.filter((s) => s.ms > boundOf(s)).sort((x, y) => x.start - y.start);
  const moments: { from: number; to: number; saves: TimedSave[]; holds: Hold[] }[] = [];
  for (const s of slow) {
    const last = moments[moments.length - 1];
    if (last && s.start <= last.to + gapMs) {
      last.saves.push(s);
      last.to = Math.max(last.to, s.start + s.ms);
    } else moments.push({ from: s.start, to: s.start + s.ms, saves: [s], holds: [] });
  }
  for (const m of moments) m.holds = holds.filter((h) => h.from < m.to && h.to > m.from);
  return moments.map((m) => ({
    ...m,
    text:
      `${m.saves.map((s) => `${s.kind} ${Math.round(s.ms)} ms`).join(", ")}; overlapping holds: ` +
      (m.holds.length ? m.holds.map(describeHold).join("; ") : "none seen"),
  }));
}

/**
 * Reads one page-load limit from the environment, refusing typos (a NaN limit would make every page-load check
 * pass however slow pages got) with a message naming the variable and the value.
 */
function readPageLimit(name: string, fallback: number, whole = false): number {
  return readEnvNumber(name, process.env[name], fallback, { min: 0, whole, what: "page-load limit" });
}

/** timePageRounds / timePagesUntil give up on a timed page read after this long (the read fails the run instead). */
export const PAGE_READ_TIMEOUT_MS = 10_000;
/** timePageRounds (phase 1: rebuilds waiting for a save) times this many back-to-back rounds of page reads. */
export const PAGE_PHASE1_ROUNDS = 3;
/** timePagesUntil (phase 2: rebuilds running) fails if the work runs longer than this while page reads are timed. */
export const PAGE_PHASE_MAX_MS = 120_000;
/**
 * The phases of page reads in test-rebuilds-together.mts, each with the longest slow moment it can show (a read
 * past PAGE_READ_TIMEOUT_MS fails the run instead) and the most separate slow moments it can show (null: no fixed
 * number). TEST_PAGE_MOMENT_MS must be below every phase's longest moment and TEST_PAGE_SLOW_MOMENTS below every
 * phase's most moments, or the moment-length or moment-count check could never fire in that phase.
 */
export const PAGE_PHASES: readonly { name: string; longestMomentMs: number; mostMoments: number | null; why: string; rounds?: number }[] = [
  {
    name: "phase 1 (all four rebuilds waiting for a save)",
    rounds: PAGE_PHASE1_ROUNDS,
    longestMomentMs: PAGE_PHASE1_ROUNDS * PAGE_READ_TIMEOUT_MS,
    // A round's page reads all start together and overlap, so each round is at most one slow moment.
    mostMoments: PAGE_PHASE1_ROUNDS,
    why: `it times only ${PAGE_PHASE1_ROUNDS} rounds of page reads of up to ${PAGE_READ_TIMEOUT_MS} ms each`,
  },
  {
    name: "phase 2 (the four rebuilds running side by side)",
    longestMomentMs: PAGE_PHASE_MAX_MS + PAGE_READ_TIMEOUT_MS,
    mostMoments: null,
    why: `it stops after ${PAGE_PHASE_MAX_MS} ms plus one last read of up to ${PAGE_READ_TIMEOUT_MS} ms`,
  },
];
/**
 * Refuses a phase of timed page reads that did not run the way PAGE_PHASES assumes (checkPageLimits trusts its
 * longestMomentMs). The rounds are counted from the reads themselves (each round times every one of the
 * pagesPerRound pages once), so a test loop that times fewer or more rounds than a phase's set count fails here
 * whatever the constants say; and the reads, from the first start to the last end, must span no longer than
 * longestMomentMs. A test that adds sleeps between phase 1's rounds, changes how many it times, or stretches
 * phase 2's deadline fails here instead of silently allowing different moments than TEST_PAGE_MOMENT_MS was
 * checked against. Returns the number of rounds counted.
 */
export function assertPhaseSpan(phase: (typeof PAGE_PHASES)[number], pagesPerRound: number, reads: TimedSave[]): number {
  if (!(pagesPerRound > 0) || reads.length % pagesPerRound !== 0) {
    throw new Error(
      `${phase.name} recorded ${reads.length} page reads, not whole rounds of ${pagesPerRound} pages; ` +
        `record every page of every round`,
    );
  }
  const rounds = reads.length / pagesPerRound;
  if (phase.rounds !== undefined && rounds !== phase.rounds) {
    throw new Error(
      `${phase.name} timed ${rounds} rounds of page reads, but PAGE_PHASES assumes ${phase.rounds} ` +
        `(${phase.why}); keep the test's loop and PAGE_PHASES in step`,
    );
  }
  if (reads.length === 0) return 0;
  const from = Math.min(...reads.map((r) => r.start));
  const to = Math.max(...reads.map((r) => r.start + r.ms));
  const span = to - from;
  if (span > phase.longestMomentMs) {
    throw new Error(
      `${phase.name} timed page reads over ${Math.round(span)} ms, but PAGE_PHASES assumes at most ` +
        `${phase.longestMomentMs} ms (${phase.why}), so slow moments longer than checkPageLimits allowed for could ` +
        `go uncounted; keep the test's loop (no sleeps between phase 1's rounds, phase 2's deadline) and PAGE_PHASES in step`,
    );
  }
  return rounds;
}

/** Every page read's usual bound is three times its usual time plus this, so no bound is below it. */
export const PAGE_BOUND_SLACK_MS = 300;

/**
 * Refuses page-load limits under which one of assertReadWaits' checks could never fire (the run would pass that
 * check however slow pages got), naming the variables involved:
 *  - a read over its bound + TEST_PAGE_LIMIT_EXTRA_MS must be possible before the read times out;
 *  - a slow moment longer than TEST_PAGE_MOMENT_MS must fit in every phase (PAGE_PHASES: phase 1's few rounds
 *    of reads, phase 2's time limit plus one last read), or that phase could never fail on a long stall;
 *  - TEST_PAGE_SLOW_MOMENTS must be below the most separate slow moments every phase can show (phase 1's rounds
 *    each make at most one), or that phase could never fail on too many separate slow moments;
 *  - with slow moments tolerated (TEST_PAGE_SLOW_MOMENTS above 0), a moment must be able to stay within
 *    TEST_PAGE_MOMENT_MS: every slow read is over its bound (at least 300 ms), so a moment limit at or below that
 *    fails every slow moment, and neither the tolerated moments nor the per-read limit could ever come into play.
 */
export function checkPageLimits<T extends { limitExtraMs: number; momentMs: number; momentsAllowed: number }>(limits: T): T {
  const { limitExtraMs, momentMs, momentsAllowed } = limits;
  if (limitExtraMs + PAGE_BOUND_SLACK_MS >= PAGE_READ_TIMEOUT_MS) {
    throw new Error(
      `TEST_PAGE_LIMIT_EXTRA_MS=${limitExtraMs} must be below ${PAGE_READ_TIMEOUT_MS - PAGE_BOUND_SLACK_MS}: a read's ` +
        `limit (its usual bound, at least ${PAGE_BOUND_SLACK_MS} ms, plus TEST_PAGE_LIMIT_EXTRA_MS) would be at or past ` +
        `the ${PAGE_READ_TIMEOUT_MS} ms page-read timeout, so the per-read limit could never catch anything ` +
        `(lower TEST_PAGE_LIMIT_EXTRA_MS; default 3000)`,
    );
  }
  for (const phase of PAGE_PHASES) {
    if (momentMs >= phase.longestMomentMs) {
      throw new Error(
        `TEST_PAGE_MOMENT_MS=${momentMs} must be below ${phase.longestMomentMs}: no slow moment in ${phase.name} can ` +
          `last that long (${phase.why}), so the moment-length check could never catch anything there ` +
          `(lower TEST_PAGE_MOMENT_MS; default 5000)`,
      );
    }
  }
  if (momentsAllowed > 0 && momentMs <= PAGE_BOUND_SLACK_MS) {
    throw new Error(
      `TEST_PAGE_MOMENT_MS=${momentMs} must be above ${PAGE_BOUND_SLACK_MS} with TEST_PAGE_SLOW_MOMENTS=${momentsAllowed}: ` +
        `every slow read takes over ${PAGE_BOUND_SLACK_MS} ms, so every slow moment would fail the moment-length check ` +
        `and the ${momentsAllowed} tolerated slow moment(s) and TEST_PAGE_LIMIT_EXTRA_MS could never come into play ` +
        `(raise TEST_PAGE_MOMENT_MS, or set TEST_PAGE_SLOW_MOMENTS=0 to fail on any slow read; defaults are 5000 and 1)`,
    );
  }
  for (const phase of PAGE_PHASES) {
    if (phase.mostMoments !== null && momentsAllowed >= phase.mostMoments) {
      throw new Error(
        `TEST_PAGE_SLOW_MOMENTS=${momentsAllowed} must be below ${phase.mostMoments}: ${phase.name} can show at most ` +
          `${phase.mostMoments} separate slow moments (${phase.why}, each round at most one moment), so the ` +
          `slow-moment count check could never catch anything there (lower TEST_PAGE_SLOW_MOMENTS; default 1)`,
      );
    }
  }
  return limits;
}

/** The page-read limits of test-rebuilds-together.mts (env overrides: TEST_PAGE_LIMIT_EXTRA_MS, TEST_PAGE_MOMENT_MS, TEST_PAGE_SLOW_MOMENTS). */
export const PAGE_LIMITS = checkPageLimits({
  /** No page read may take longer than its usual bound plus this, ever. */
  limitExtraMs: readPageLimit("TEST_PAGE_LIMIT_EXTRA_MS", 3000),
  /** A slow moment may not last longer than this (pages slow round after round is not one stall). */
  momentMs: readPageLimit("TEST_PAGE_MOMENT_MS", 5000),
  /** Slow rounds within this of each other are one moment (the reads come in back-to-back rounds). */
  gapMs: 150,
  /** Slow moments tolerated per phase. */
  momentsAllowed: readPageLimit("TEST_PAGE_SLOW_MOMENTS", 1, true),
});

/** A page a timing test reads: its name (used in timeout errors) and how to read it. */
export type TimedPage = readonly [name: string, read: () => Promise<unknown>];
/** One round of timed page reads: every page read at the same time, each one's start and time in ms, and its result. */
export interface PageRound {
  times: number[];
  starts: number[];
  results: unknown[];
}

/**
 * Timed reads made by timePageRounds / timePagesUntil. assertReadWaits accepts only these, so every page-timing test
 * reads pages with PAGE_READ_TIMEOUT_MS, PAGE_PHASE1_ROUNDS and PAGE_PHASE_MAX_MS (the values checkPageLimits
 * assumes) and cannot pass timeouts of its own.
 */
const sharedTimedReads = new WeakSet<TimedSave[]>();

function readWithin<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: no answer within ${PAGE_READ_TIMEOUT_MS} ms`)), PAGE_READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Every page read once, all at the same time (as several people loading pages), each given up after PAGE_READ_TIMEOUT_MS. */
async function timedRound(pages: readonly TimedPage[]): Promise<PageRound> {
  const out = await Promise.all(
    pages.map(async ([name, read]) => {
      const t = performance.now();
      const result = await readWithin(read(), name);
      return { start: t, t: performance.now() - t, result };
    }),
  );
  return { times: out.map((o) => o.t), starts: out.map((o) => o.start), results: out.map((o) => o.result) };
}

function timedReadsOf(pages: readonly TimedPage[], kinds: readonly string[]) {
  if (kinds.length !== pages.length) throw new Error(`${kinds.length} kinds given for ${pages.length} timed pages`);
  const reads: TimedSave[] = [];
  sharedTimedReads.add(reads);
  const record = (round: PageRound) => round.times.forEach((t, i) => reads.push({ kind: kinds[i], start: round.starts[i], ms: t }));
  return { reads, record };
}

/**
 * Phase 1 page timing: PAGE_PHASE1_ROUNDS back-to-back rounds of `pages`, each read recorded under its `kinds`
 * entry (what boundOf looks up). `each` sees every round (e.g. to compare results).
 */
export async function timePageRounds(
  pages: readonly TimedPage[],
  kinds: readonly string[],
  each?: (round: PageRound) => void,
): Promise<TimedSave[]> {
  const { reads, record } = timedReadsOf(pages, kinds);
  for (let i = 0; i < PAGE_PHASE1_ROUNDS; i++) {
    const round = await timedRound(pages);
    each?.(round);
    record(round);
  }
  return reads;
}

/**
 * Phase 2 page timing: rounds of `pages` (pauseMs apart) until `done()`, failing with `what` once PAGE_PHASE_MAX_MS
 * has passed. Each read is recorded under its `kinds` entry; `each` sees every round.
 */
export async function timePagesUntil(
  pages: readonly TimedPage[],
  kinds: readonly string[],
  done: () => boolean,
  what: string,
  each?: (round: PageRound) => void,
  pauseMs = 20,
): Promise<TimedSave[]> {
  const { reads, record } = timedReadsOf(pages, kinds);
  const deadline = Date.now() + PAGE_PHASE_MAX_MS;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`${what} did not finish within ${PAGE_PHASE_MAX_MS} ms`);
    const round = await timedRound(pages);
    each?.(round);
    record(round);
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  return reads;
}

/**
 * Page reads' version of assertSaveWaits: `boundOf` is each read's usual bound. Prints every slow moment with what
 * the rebuilds were doing then, and fails if a read went past its bound + PAGE_LIMITS.limitExtraMs, a slow moment
 * lasted over PAGE_LIMITS.momentMs, or reads were slow at more than the allowed number of separate moments.
 * `reads` must be the list timePageRounds / timePagesUntil returned (any other list is refused, so no test can time
 * its pages with timeouts checkPageLimits does not know about).
 */
export function assertReadWaits(reads: TimedSave[], holds: Hold[], boundOf: (r: TimedSave) => number, label: string): void {
  const { limitExtraMs, momentMs, gapMs, momentsAllowed } = PAGE_LIMITS;
  if (!sharedTimedReads.has(reads)) {
    throw new Error(
      `${label}: page reads must be timed with timePageRounds / timePagesUntil (save-waits.ts), which use ` +
        `PAGE_READ_TIMEOUT_MS, PAGE_PHASE1_ROUNDS and PAGE_PHASE_MAX_MS; this list was built elsewhere`,
    );
  }
  if (!reads.length) return;
  const moments = slowMoments(reads, holds, boundOf, gapMs);
  for (const m of moments) console.log(`     slow moment (page reads over their usual bound; ${label}): ${m.text}`);
  const over = reads
    .filter((r) => r.ms > boundOf(r) + limitExtraMs)
    .reduce<TimedSave | null>((w, r) => (!w || r.ms - boundOf(r) > w.ms - boundOf(w) ? r : w), null);
  if (over) {
    throw new Error(
      `${over.kind} took ${Math.round(over.ms)} ms (limit ${Math.round(boundOf(over) + limitExtraMs)} ms; ${label}): ` +
        (moments.find((m) => m.saves.includes(over))?.text ?? ""),
    );
  }
  const long = moments.find((m) => m.to - m.from > momentMs);
  if (long) {
    throw new Error(
      `page reads stayed slow for ${Math.round(long.to - long.from)} ms straight (at most ${momentMs} ms; ${label}): ${long.text}`,
    );
  }
  if (moments.length > momentsAllowed) {
    throw new Error(
      `page reads went over their usual time at ${moments.length} separate moments (at most ${momentsAllowed}; ${label}):\n  ` +
        moments.map((m) => m.text).join("\n  "),
    );
  }
}
