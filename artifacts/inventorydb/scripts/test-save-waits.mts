// Checks the slow-save check in save-waits.ts on its own (no database): the rebuild save-time tests trust
// assertSaveWaits / slowMoments to fail when saves really keep stalling, so feed them made-up saves and holds.
// SAVE_LIMITS reads its env overrides once at import, so each limits setup runs in a child process of this file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOOSE_LIMITS,
  PAGE_LIMITS,
  PAGE_PHASE1_ROUNDS,
  PAGE_PHASES,
  PAGE_READ_TIMEOUT_MS,
  SAVE_LIMITS,
  SAVE_PHASE_WAIT_MS,
  assertPhaseSpan,
  HOLD_SLOW_SAVE,
  assertReadWaits,
  assertSaveWaits,
  checkHoldSlowSave,
  checkLimits,
  checkPageLimits,
  checkSaveTimeouts,
  describeSaveLimits,
  readLimit,
  readLooseOptIn,
  slowMoments,
  timePageRounds,
  timePagesUntil,
  type Hold,
  type TimedPage,
  type TimedSave,
} from "./save-waits";

const save = (kind: string, start: number, ms: number): TimedSave => ({ kind, start, ms });
const hold = (rebuild: string, from: number, to: number, waits: [string, number][] = [["DataFileWrite", 3]]): Hold => ({
  rebuild,
  pid: 4242,
  from,
  to,
  waits: new Map(waits),
  holdsSaves: true,
  locks: new Set(["events ShareLock", "items ShareLock"]),
});

/**
 * The page-read timeouts can no longer drift per script: assertReadWaits accepts only reads timed by
 * timePageRounds / timePagesUntil (save-waits.ts), which always use PAGE_READ_TIMEOUT_MS, PAGE_PHASE1_ROUNDS and
 * PAGE_PHASE_MAX_MS. What is left for a script to get wrong is its page bounds (checkPageLimits assumes every bound
 * is at least PAGE_BOUND_SLACK_MS) and timing its pages some other way. Lists each such problem in its source.
 */
function pageLimitDrift(source: string): string[] {
  const code = codeOf(source);
  const problems: string[] = [];
  const imported = /import\s*\{([^}]*)\}\s*from\s*["']\.\/save-waits["']/.exec(code)?.[1] ?? "";
  if (!/\bPAGE_BOUND_SLACK_MS\b/.test(imported)) problems.push("PAGE_BOUND_SLACK_MS is not imported from ./save-waits");
  if (/\b(?:const|let|var)\s+PAGE_BOUND_SLACK_MS\b/.test(code)) problems.push("PAGE_BOUND_SLACK_MS is redefined locally");
  if (!/\btimePage(?:Rounds|sUntil)\b/.test(imported) || !/\btimePage(?:Rounds|sUntil)\s*\(/.test(code)) {
    problems.push("does not time its page reads with timePageRounds / timePagesUntil from ./save-waits");
  }
  const boundName = /\bboundOf\s*=[^;\n]*=>\s*(\w+)\[/.exec(code)?.[1];
  const bound = boundName && new RegExp(`\\b(?:const|let)\\s+${boundName}\\s*=([^;]+);`).exec(code)?.[1];
  if (!bound) problems.push("page bounds (boundOf => bound[...]) not found");
  else if (!/\bPAGE_BOUND_SLACK_MS\b/.test(bound)) problems.push(`page bounds "${bound.trim()}" do not use PAGE_BOUND_SLACK_MS`);
  else if (/[+-]\s*\d|(?<![*/]\s*)\b\d[\d_.]*\s*[+-]/.test(bound)) problems.push(`page bounds "${bound.trim()}" add a hard-coded slack`);
  return problems;
}

/** Source without comments, so a mention of assertReadWaits in a comment does not count as a call. */
function codeOf(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/**
 * Every script in `dir` (other than save-waits.ts, which defines it, and this file) that uses assertReadWaits in
 * its code, under any name it is imported as, so checkPageLimits' guarantees are checked for each page-timing test.
 */
function pageTimingScripts(dir: string): string[] {
  const own = fileURLToPath(import.meta.url).split(/[\\/]/).at(-1);
  return readdirSync(dir)
    .filter((f) => /\.(?:mts|ts|mjs|js)$/.test(f) && f !== "save-waits.ts" && f !== own)
    .filter((f) => /\bassertReadWaits\b/.test(codeOf(readFileSync(join(dir, f), "utf8"))))
    .sort();
}

/** pageLimitDrift for every page-timing script in `dir`, as "file: problem" lines (empty when all use the limits). */
function pageLimitDriftIn(dir: string): { files: string[]; problems: string[] } {
  const files = pageTimingScripts(dir);
  const problems = files.flatMap((f) => pageLimitDrift(readFileSync(join(dir, f), "utf8")).map((p) => `${f}: ${p}`));
  return { files, problems };
}

async function pageLimitsInUse() {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const all = pageLimitDriftIn(dir);
  assert.ok(all.files.includes("test-rebuilds-together.mts"), `page-timing scripts not found (found ${JSON.stringify(all.files)})`);
  assert.deepEqual(all.problems, [], "every script calling assertReadWaits must time pages with the shared helpers and bounds");
  const source = readFileSync(join(dir, "test-rebuilds-together.mts"), "utf8");
  // The source check catches each kind of drift.
  const drifts: [string, string | RegExp, string, string][] = [
    ["bound slack", "t * 3 + PAGE_BOUND_SLACK_MS", "t * 3 + 300", "do not use PAGE_BOUND_SLACK_MS"],
    ["extra slack", "t * 3 + PAGE_BOUND_SLACK_MS", "t * 3 + PAGE_BOUND_SLACK_MS + 200", "add a hard-coded slack"],
    ["local constant", "const PAGES_LIMIT_TEXT", "const PAGE_BOUND_SLACK_MS = 100;\nconst PAGES_LIMIT_TEXT", "PAGE_BOUND_SLACK_MS is redefined locally"],
    ["not imported", "  PAGE_BOUND_SLACK_MS,\n", "", "PAGE_BOUND_SLACK_MS is not imported"],
    ["own timing", /\btimePage(?:Rounds|sUntil)\b/g, "readPagesTimed", "does not time its page reads with timePageRounds"],
  ];
  for (const [what, from, to, expected] of drifts) {
    const changed = source.replace(from, to);
    assert.notEqual(changed, source, `drift "${what}": test-rebuilds-together.mts no longer has ${from}`);
    const found = pageLimitDrift(changed);
    assert.ok(found.some((p) => p.includes(expected)), `drift "${what}" not caught: ${JSON.stringify(found)}`);
  }
  // A second page-timing script is found and checked too, including one that wraps the shared helper in its own.
  const tmp = mkdtempSync(join(tmpdir(), "page-limits-"));
  try {
    writeFileSync(join(tmp, "test-rebuilds-together.mts"), source);
    writeFileSync(join(tmp, "save-waits.ts"), "export function assertReadWaits() {}\n");
    writeFileSync(join(tmp, "test-no-pages.mts"), "// mentions assertReadWaits only in a comment\nexport {};\n");
    assert.deepEqual(pageLimitDriftIn(tmp), { files: ["test-rebuilds-together.mts"], problems: [] });
    const wrapped = [
      'import { PAGE_BOUND_SLACK_MS, assertReadWaits as check, timePageRounds } from "./save-waits";',
      "const bound = usual.map((t) => Math.round(t * 3 + PAGE_BOUND_SLACK_MS));",
      "const boundOf = (r) => bound[r.i];",
      "const timeAll = () => timePageRounds(PAGES, kinds);",
      'check(await timeAll(), [], boundOf, "made-up");',
    ].join("\n");
    writeFileSync(join(tmp, "test-other-pages.mts"), wrapped);
    let r = pageLimitDriftIn(tmp);
    assert.deepEqual(r.files, ["test-other-pages.mts", "test-rebuilds-together.mts"]);
    assert.deepEqual(r.problems, [], "a script wrapping timePageRounds in its own helper is accepted");
    // A script timing pages with its own loop and timeout is named, not passed.
    writeFileSync(
      join(tmp, "test-other-pages.mts"),
      wrapped.replace(", timePageRounds", "").replace("timePageRounds(PAGES, kinds)", "readPages(15_000)"),
    );
    r = pageLimitDriftIn(tmp);
    assert.deepEqual(r.problems, ["test-other-pages.mts: does not time its page reads with timePageRounds / timePagesUntil from ./save-waits"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // At run time, assertReadWaits refuses reads not timed by the shared helpers (e.g. with a timeout of their own).
  const pages: TimedPage[] = [["page a", async () => "a"], ["page b", async () => "b"]];
  const kinds = ["page a (usual 1 ms)", "page b (usual 1 ms)"];
  assert.throws(() => assertReadWaits([save(kinds[0], 0, 1)], [], () => 10_000, "own loop"), /must be timed with timePageRounds/);
  assert.throws(() => assertReadWaits([], [], () => 10_000, "empty own list"), /must be timed with timePageRounds/);
  let seen = 0;
  const rounds = await timePageRounds(pages, kinds, (round) => {
    assert.deepEqual(round.results, ["a", "b"]);
    seen++;
  });
  assert.equal(seen, PAGE_PHASE1_ROUNDS);
  assert.deepEqual(rounds.map((x) => x.kind), Array.from({ length: PAGE_PHASE1_ROUNDS }, () => kinds).flat());
  assertReadWaits(rounds, [], () => 10_000, "shared rounds");
  // A copy (e.g. filtered) is a list the helpers did not hand out, so it is refused too.
  assert.throws(() => assertReadWaits(rounds.filter(() => true), [], () => 10_000, "copy"), /must be timed with timePageRounds/);
  let left = 4;
  const until = await timePagesUntil(pages, kinds, () => left-- <= 0, "made-up work", undefined, 0);
  assert.equal(until.length, 4 * pages.length);
  assertReadWaits(until, [], () => 10_000, "shared until");
  await assert.rejects(timePageRounds(pages, ["only one"]), /1 kinds given for 2 timed pages/);
  console.log(`ok   save-wait check: every page-timing script (${all.files.join(", ")}) times page reads with the shared helpers the limits assume`);
}

/** The tests that time saves against SAVE_LIMITS (run-db-tests.mts' SAVE_LIMIT_TESTS). */
const SAVE_TIME_TESTS = ["test-rebuild-saves", "test-rebuild-kill", "test-rebuild-fail", "test-rebuild-final-fail", "test-totals-kill"];

/**
 * checkSaveTimeouts trusts the save-time tests to give up on a phase only after SAVE_PHASE_WAIT_MS and never to
 * give up on a save at all. Reads one test's source and lists every place it drifts from that: SAVE_PHASE_WAIT_MS
 * redefined locally, a deadline (`const x = performance.now() + ...` / `Date.now() + ...`) set to anything but
 * SAVE_PHASE_WAIT_MS, an elapsed-time comparison against a number, a setTimeout other than the sleep helper's,
 * a Promise.race or AbortSignal timeout, or a database timeout (statement / lock / idle-in-transaction) set by the test.
 */
function saveLimitDrift(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const problems: string[] = [];
  const imported = /import\s*\{([^}]*)\}\s*from\s*["']\.\/save-waits["']/.exec(code)?.[1] ?? "";
  if (/\b(?:const|let|var)\s+SAVE_PHASE_WAIT_MS\b/.test(code)) problems.push("SAVE_PHASE_WAIT_MS is redefined locally");
  let deadlines = 0;
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:performance|Date)\.now\(\)\s*\+\s*([^;\n]+)/g)) {
    deadlines++;
    if (m[2].trim() !== "SAVE_PHASE_WAIT_MS") {
      problems.push(`deadline "${m[1]}" is now() + ${m[2].trim()} instead of SAVE_PHASE_WAIT_MS`);
    }
  }
  if (deadlines && !/\bSAVE_PHASE_WAIT_MS\b/.test(imported)) problems.push("SAVE_PHASE_WAIT_MS is not imported from ./save-waits");
  for (const m of code.matchAll(/(?:performance|Date)\.now\(\)\s*-\s*[\w.]+\s*[<>]=?\s*([\d_.]+)/g)) {
    problems.push(`elapsed time compared with a hard-coded ${m[1]} ms`);
  }
  for (const m of code.matchAll(/\bsetTimeout\(([^)]*)\)/g)) {
    if (!/^\s*\w+\s*,\s*ms\s*$/.test(m[1])) problems.push(`setTimeout(${m[1].trim()}) gives up on its own timer`);
  }
  if (/\bPromise\.race\(/.test(code)) problems.push("Promise.race can give up on a save or phase on its own timer");
  if (/\bAbortSignal\.timeout\(/.test(code)) problems.push("AbortSignal.timeout gives up on its own timer");
  for (const m of code.matchAll(/\b(statement_timeout|lock_timeout|idle_in_transaction_session_timeout)\b/g)) {
    problems.push(`sets ${m[1]}, which can end a save before the hard limit is checked`);
  }
  return problems;
}

function saveLimitsInUse() {
  const sources = new Map<string, string>();
  for (const name of SAVE_TIME_TESTS) {
    const source = readFileSync(fileURLToPath(new URL(`./${name}.mts`, import.meta.url)), "utf8");
    sources.set(name, source);
    assert.deepEqual(saveLimitDrift(source), [], `${name}.mts must wait for phases with SAVE_PHASE_WAIT_MS only`);
  }
  // The check itself catches each kind of drift.
  const kill = sources.get("test-rebuild-kill")!;
  const saves = sources.get("test-rebuild-saves")!;
  const drifts: [string, string, string | RegExp, string, string][] = [
    ["phase deadline", kill, /performance\.now\(\) \+ SAVE_PHASE_WAIT_MS;/, "performance.now() + 120_000;", "now() + 120_000 instead of SAVE_PHASE_WAIT_MS"],
    ["named wait", kill, /performance\.now\(\) \+ SAVE_PHASE_WAIT_MS;/, "performance.now() + WAIT_MS;", "now() + WAIT_MS instead of SAVE_PHASE_WAIT_MS"],
    ["overlap pause", saves, "performance.now() + SAVE_PHASE_WAIT_MS", "performance.now() + 60_000", "now() + 60_000 instead"],
    ["local constant", kill, "const SAVERS = 3;", "const SAVERS = 3;\nconst SAVE_PHASE_WAIT_MS = 4000;", "SAVE_PHASE_WAIT_MS is redefined locally"],
    ["not imported", kill, "SAVE_PHASE_WAIT_MS, assertSaveWaits", "assertSaveWaits", "SAVE_PHASE_WAIT_MS is not imported"],
    ["elapsed check", kill, "const deadline = performance.now() + SAVE_PHASE_WAIT_MS;", "const t1 = performance.now();\n  if (performance.now() - t1 > 3000) throw new Error();", "hard-coded 3000 ms"],
    ["save timeout", kill, "await (kind === \"new\" ? newHandover(db, k) : editOld(db, k));", "await Promise.race([kind === \"new\" ? newHandover(db, k) : editOld(db, k), sleep(3000)]);", "Promise.race"],
    ["timer", kill, "await sleep(20);", "setTimeout(() => { stop = true; }, 4000);", "gives up on its own timer"],
    ["db timeout", kill, "const poolA = createPool(process.env.DATABASE_URL);", "const poolA = createPool(process.env.DATABASE_URL);\npoolA.on(\"connect\", (c) => void c.query(\"set statement_timeout = 3000\"));", "sets statement_timeout"],
  ];
  for (const [what, source, from, to, expected] of drifts) {
    const changed = source.replace(from, to);
    assert.notEqual(changed, source, `drift "${what}": the test no longer has ${from}`);
    const found = saveLimitDrift(changed);
    assert.ok(found.some((p) => p.includes(expected)), `drift "${what}" not caught: ${JSON.stringify(found)}`);
  }
  console.log("ok   save-wait check: the rebuild save-time tests wait for phases only with SAVE_PHASE_WAIT_MS, checked at start");
}

const SAVE_CHECKS = ["assertSaveWaits", "slowMoments"] as const;

/** The top-level comma-separated arguments of every call `name(...)` in `code` (strings and nesting respected). */
function callArgs(code: string, name: string): string[][] {
  const calls: string[][] = [];
  for (const m of code.matchAll(new RegExp(`(?<![\\w.$])${name}\\s*\\(`, "g"))) {
    const args: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let current = "";
    for (let i = m.index + m[0].length; i < code.length; i++) {
      const c = code[i];
      if (quote) {
        current += c;
        if (c === "\\") current += code[++i] ?? "";
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) {
        if (depth === 0) {
          if (current.trim()) args.push(current.trim());
          break;
        }
        depth--;
      } else if (c === "," && depth === 0) {
        args.push(current.trim());
        current = "";
        continue;
      }
      current += c;
    }
    calls.push(args);
  }
  return calls;
}

/**
 * assertSaveWaits judges saves by SAVE_LIMITS (the limits run-db-tests prints and checks at the start of the run).
 * Reads a save-timing script and lists every way it could judge saves by limits of its own instead: assertSaveWaits
 * / slowMoments / SAVE_LIMITS not imported from ./save-waits (or imported under another name), defined or changed
 * locally, slowMoments given a bound other than SAVE_LIMITS.boundMs (or a gap of its own), assertSaveWaits given
 * extra arguments, a save's time compared with a hard-coded number, or slow moment lines printed by hand.
 */
function saveBoundDrift(source: string): string[] {
  const code = codeOf(source);
  const problems: string[] = [];
  const imported = /import\s*\{([^}]*)\}\s*from\s*["']\.\/save-waits["']/.exec(code)?.[1] ?? "";
  const names = imported.split(",").map((s) => s.trim().replace(/^type\s+/, ""));
  for (const name of [...SAVE_CHECKS, "SAVE_LIMITS"]) {
    const used = new RegExp(`(?<![\\w.$])${name}\\b`).test(code.replace(/import\s*\{[^}]*\}\s*from\s*["'][^"']*["']/g, ""));
    const alias = names.find((n) => new RegExp(`^${name}\\s+as\\s+\\w+$`).test(n));
    if (alias) problems.push(`imports ${alias}; cannot verify the save limits it is called with`);
    else if (used && !names.includes(name)) problems.push(`${name} is not imported from ./save-waits`);
    if (new RegExp(`\\b(?:function\\s*\\*?\\s*|(?:const|let|var)\\s+)${name}\\b`).test(code)) {
      problems.push(`${name} is defined locally`);
    }
  }
  if (/\bSAVE_LIMITS\s*(?:\.\s*\w+|\[[^\]]*\])\s*(?:[-+*/]?=(?!=)|\+\+|--)|Object\.(?:assign|defineProperty)\(\s*SAVE_LIMITS\b|\{[^}]*\}\s*=\s*SAVE_LIMITS\b(?![.\w])/.test(code)) {
    problems.push("changes SAVE_LIMITS or reads it into local copies");
  }
  for (const args of callArgs(code, "slowMoments")) {
    if (args[2] !== "SAVE_LIMITS.boundMs") {
      problems.push(`slowMoments(${args.join(", ")}) uses its own bound ${args[2] ?? "(none)"} instead of SAVE_LIMITS.boundMs`);
    }
    if (args.length > 3) problems.push(`slowMoments(${args.join(", ")}) passes its own gap ${args[3]}`);
  }
  for (const args of callArgs(code, "assertSaveWaits")) {
    if (args.length !== 3) problems.push(`assertSaveWaits(${args.join(", ")}) takes (saves, holds, label), not ${args.length} arguments`);
  }
  for (const m of code.matchAll(/\.ms\s*[<>]=?\s*\d[\d_.]*|\b\d[\d_.]*\s*[<>]=?\s*[\w.]+\.ms\b/g)) {
    problems.push(`compares a save time with a hard-coded number (${m[0]}) instead of SAVE_LIMITS`);
  }
  if (/slow moment \(over/.test(code)) problems.push("prints its own slow moment lines instead of leaving them to assertSaveWaits");
  return problems;
}

/** Every script in `dir` (other than save-waits.ts and this file) that calls or imports assertSaveWaits / slowMoments. */
function saveTimingScripts(dir: string): string[] {
  const own = fileURLToPath(import.meta.url).split(/[\\/]/).at(-1);
  const uses = new RegExp(`(?<![\\w.$])(?:${SAVE_CHECKS.join("|")})\\s*\\(|import\\s*\\{[^}]*\\b(?:${SAVE_CHECKS.join("|")})\\b[^}]*\\}`);
  return readdirSync(dir)
    .filter((f) => /\.(?:mts|ts|mjs|js)$/.test(f) && f !== "save-waits.ts" && f !== own)
    .filter((f) => uses.test(codeOf(readFileSync(join(dir, f), "utf8"))))
    .sort();
}

/** What a script uses to time saves: watching rebuild holds, collecting timed saves, or finding the longest hold. */
const SAVE_TIMERS = ["HoldWatcher", "TimedSave", "longestHold"] as const;

/** Scripts that use HoldWatcher only to check HoldWatcher itself; they time no saves (TimedSave / longestHold still count). */
const HOLD_WATCHER_SELF_TESTS = ["test-hold-watcher.mts"];

/**
 * The save timers (SAVE_TIMERS) a script uses: imported from ./save-waits (under any name), reached through a
 * namespace import of it, `new HoldWatcher(`, or TimedSave anywhere. A local variable that happens to be called
 * longestHold (test-event-totals) is not a save timer.
 */
function saveTimersUsed(source: string): string[] {
  const code = codeOf(source);
  const imported = [...code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']\.\/save-waits(?:\.[mc]?[jt]s)?["']/g)]
    .flatMap((m) => m[1].split(","))
    .map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim());
  const namespaces = [...code.matchAll(/import\s*(?:type\s*)?\*\s*as\s+(\w+)\s*from\s*["']\.\/save-waits(?:\.[mc]?[jt]s)?["']/g)].map((m) => m[1]);
  return SAVE_TIMERS.filter(
    (name) =>
      imported.includes(name) ||
      namespaces.some((ns) => new RegExp(`(?<![\\w.$])${ns}\\s*\\.\\s*${name}\\b`).test(code)) ||
      (name === "HoldWatcher" && /\bnew\s+HoldWatcher\b/.test(code)) ||
      (name === "TimedSave" && /(?<![\w.$])TimedSave\b/.test(code)),
  );
}

/**
 * Where a script records timed saves of its own: arrays declared as TimedSave[] / Array<TimedSave> (or cast to one),
 * and object literals shaped like a timed save (start and ms keys). Page reads never look like this: assertReadWaits
 * accepts only the arrays timePageRounds / timePagesUntil return (it refuses any other at run time), so a script
 * timing only page reads never declares or fills a TimedSave array itself.
 */
function saveRecords(code: string): string[] {
  const ts = String.raw`(?:[\w$]+\s*\.\s*)?TimedSave`;
  const arrayType = String.raw`(?:${ts}\s*\[\s*\]|(?:Readonly)?Array\s*<\s*${ts}\s*>)`;
  const found = new Set<string>();
  for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*:\s*${arrayType}`, "g"))) found.add(m[1]);
  for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*=\s*\[[^\]]*\]\s*as\s+${arrayType}`, "g"))) found.add(m[1]);
  for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*=\s*new\s+Array\s*<\s*${ts}\s*>`, "g"))) found.add(m[1]);
  const key = (k: string) => String.raw`(?<![\w$.])${k}\s*(?=[:,}])`;
  const literal = new RegExp(String.raw`\{(?=[^{}]*${key("start")})(?=[^{}]*${key("ms")})[^{}]*\}`, "g");
  for (const m of code.matchAll(literal)) {
    // A destructuring pattern (`const { start, ms } = r`, `for (const { start, ms } of reads)`, `({ start, ms }) =>`)
    // reads a timed save; it does not record one.
    if (/\b(?:const|let|var)\s*$/.test(code.slice(0, m.index)) || /^\s*(?:=(?![=>])|of\b|\)\s*=>)/.test(code.slice(m.index + m[0].length))) continue;
    found.add(m[0].replace(/\s+/g, " "));
  }
  return [...found];
}

/**
 * A script that times saves must hand them to assertSaveWaits, or nothing holds them to SAVE_LIMITS and it passes
 * however slow saves get. Scripts that time page reads instead (assertReadWaits, checked by the page-timing scan)
 * are let off only while they record no saves of their own (saveRecords): checking page reads does not excuse
 * saves timed alongside them. HoldWatcher's own test (HOLD_WATCHER_SELF_TESTS, while it uses nothing but
 * HoldWatcher) is let off too.
 */
function uncheckedSaveTiming(file: string, source: string): string[] {
  const code = codeOf(source);
  const timers = saveTimersUsed(source);
  if (!timers.length) return [];
  if (callArgs(code, "assertSaveWaits").length) return [];
  if (callArgs(code, "assertReadWaits").length) {
    const records = saveRecords(code);
    if (!records.length) return [];
    return [
      `records saves (${records.join(", ")}) besides its page reads but never calls assertSaveWaits; assertReadWaits ` +
        "checks only the reads, so its saves are never held to SAVE_LIMITS",
    ];
  }
  if (HOLD_WATCHER_SELF_TESTS.includes(file) && timers.every((t) => t === "HoldWatcher")) return [];
  return [`times saves (${timers.join(", ")}) but never calls assertSaveWaits, so its saves are never held to SAVE_LIMITS`];
}

/** Array methods that hand back only some of an array's saves (or something other than the saves themselves). */
const PARTIAL_COPIES = ["filter", "slice", "splice", "toSpliced", "map", "flatMap", "find", "findLast", "at", "reduce", "subarray"];

/** `a`, `a.b`, `a?.b`: a plain reference to a value, with no call, index or operator that could pick part of it. */
const PLAIN_REF = /^[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*$/;

/** The names a plain reference can carry saves under: the variable it starts from and the property it ends with. */
const refNames = (ref: string) => {
  const parts = ref.split(/\s*\??\.\s*/);
  return [parts[0], parts.at(-1)!];
};

/** The text inside the brackets that open at `code[open]`, strings and nesting respected. */
function bracketed(code: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

/** `expr` with the inside of every outer bracket emptied: `a.filter((s) => x).sort()` -> `a.filter().sort()`. */
function topLevel(expr: string): string {
  let out = "";
  for (let i = 0; i < expr.length; i++) {
    out += expr[i];
    if ("([{".includes(expr[i])) {
      const inner = bracketed(expr, i);
      i += inner.length + 1;
      if (i < expr.length) out += expr[i];
    } else if ("\"'`".includes(expr[i])) {
      const close = expr.indexOf(expr[i], i + 1);
      i = close < 0 ? expr.length : close;
      out += expr[i] ?? "";
    }
  }
  return out;
}

/** `text` split at its top-level commas (commas inside brackets or strings stay put), empty pieces dropped. */
function splitTopLevel(text: string): string[] {
  const pieces: string[] = [];
  let from = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === ",") {
      pieces.push(text.slice(from, i).trim());
      from = i + 1;
    } else if ("([{".includes(text[i])) i += bracketed(text, i).length + 1;
    else if ("\"'`".includes(text[i])) {
      const close = text.indexOf(text[i], i + 1);
      i = close < 0 ? text.length - 1 : close;
    }
  }
  return pieces.filter(Boolean);
}

/** The expression that starts at `code[from]` and runs to a top-level `;` or line end (not one followed by `.` / `?.` / `??`). */
function statementFrom(code: string, from: number): string {
  let i = from;
  while (i < code.length) {
    const c = code[i];
    if (c === ";") break;
    if (c === "\n") {
      const rest = code.slice(i + 1).trimStart();
      if (!/^(?:\??\.|\?\?|\|\||&&)/.test(rest)) break;
    }
    if ("([{".includes(c)) i += bracketed(code, i).length + 2;
    else if ("\"'`".includes(c)) {
      const close = code.indexOf(c, i + 1);
      i = close < 0 ? code.length : close + 1;
    } else i++;
  }
  return code.slice(from, i);
}

/**
 * assertSaveWaits only judges the saves it is given. Lists every way a script that calls it could keep some of its
 * timed saves away from it: a TimedSave[] array that is filled but never reaches assertSaveWaits (passed to it, copied
 * whole into an array that is, or returned to a caller whose result is), or a filtered / sliced / mapped copy passed
 * instead of the array (directly or through a variable). Followed by name across the file, so it errs on letting a
 * script through rather than flagging a real one; arrays given to assertReadWaits (page reads) count as checked.
 */
function partialSaveChecks(source: string): string[] {
  const code = codeOf(source);
  const checks = callArgs(code, "assertSaveWaits");
  if (!checks.length) return [];
  const problems: string[] = [];
  const reaching = new Set<string>();
  let fromCall = false;
  const pending: string[] = [];
  /** Follows `expr` (something whose saves reach assertSaveWaits) back to the arrays it is made of. */
  const follow = (expr: string, via: string) => {
    const e = expr.trim().replace(/\s+as\s+[\w.<>[\]\s]+$/, "");
    if (PLAIN_REF.test(e)) {
      for (const n of refNames(e)) if (!reaching.has(n)) reaching.add(n), pending.push(n);
      return;
    }
    const outline = topLevel(e);
    // A call of PARTIAL_COPIES anywhere in the outer chain (`saves.filter(...).sort()`, `run().slice(1) ?? []`).
    if (new RegExp(`\\.\\s*(?:${PARTIAL_COPIES.join("|")})\\s*\\(`).test(outline)) {
      problems.push(`passes only part of its timed saves to assertSaveWaits (${via}); pass the whole array so every slow save is held to SAVE_LIMITS`);
      return;
    }
    // `[...a, ...b]`: every element must be a whole array spread in.
    if (outline === "[]" && e.startsWith("[") && e.endsWith("]")) {
      const items = splitTopLevel(e.slice(1, -1));
      if (items.length && items.every((s) => s.startsWith("..."))) return items.forEach((s) => follow(s.slice(3), s.slice(3).trim()));
    }
    // One call of a named function or method whose result is the whole value (`await savers.stop(label)`, `run()`).
    const call = /^(?:await\s+)?(.+?)\s*\(\)$/.exec(outline);
    if (call && PLAIN_REF.test(call[1])) {
      fromCall = true;
      return;
    }
    problems.push(`passes ${via} to assertSaveWaits; pass a plain array of timed saves so every slow save is held to SAVE_LIMITS`);
  };
  for (const args of checks) if (args[0]) follow(args[0], `${args[0]}`);
  for (const args of callArgs(code, "assertReadWaits")) if (args[0] && PLAIN_REF.test(args[0])) refNames(args[0]).forEach((n) => reaching.add(n));
  while (pending.length) {
    const name = pending.shift()!;
    const assigned = new RegExp(`(?:\\b(?:const|let|var)\\s+${name}(?:\\s*:[^=;\\n]+)?|(?<![\\w.$])${name})\\s*=(?![=>])`, "g");
    for (const m of code.matchAll(assigned)) {
      const rhs = statementFrom(code, m.index + m[0].length).replace(/\s+/g, " ").trim();
      if (rhs === "[]" || /^\[\s*\]\s*as\b/.test(rhs)) continue;
      follow(rhs, `${name} = ${rhs}`);
    }
  }
  // Every TimedSave[] the script fills must reach assertSaveWaits.
  const arrays = code.matchAll(/\b(?:const|let|var)\s+(\w+)\s*:\s*(?:(?:\w+\.)?TimedSave\[\]|Array<(?:\w+\.)?TimedSave>)/g);
  for (const [, name] of arrays) {
    const filled = new RegExp(`(?<![\\w.$])${name}\\s*\\.\\s*(?:push|unshift|splice)\\s*\\(|(?<![\\w.$])${name}\\s*\\[[^\\]]+\\]\\s*=(?!=)`).test(code);
    if (!filled || reaching.has(name)) continue;
    const returned = [...code.matchAll(/\breturn\s*([\s\S])/g)].some((m) => {
      const at = m.index + m[0].length - 1;
      const value = m[1] === "{" ? bracketed(code, at) : code.slice(at).split("\n")[0];
      return m[1] === "{"
        ? new RegExp(`(?:^|[{,:])\\s*${name}\\s*(?:[,}]|$)`).test(value.replace(/\s+/g, " "))
        : new RegExp(`^${name}\\s*;?\\s*$`).test(value.trim());
    });
    if (returned && fromCall) continue;
    problems.push(`fills ${name} (TimedSave[]) but never passes it to assertSaveWaits, so its slow saves are never held to SAVE_LIMITS`);
  }
  return [...new Set(problems)];
}

/** Every script in `dir` (other than save-waits.ts and this file) that uses a save timer (saveTimersUsed). */
function saveTimerScripts(dir: string): string[] {
  const own = fileURLToPath(import.meta.url).split(/[\\/]/).at(-1);
  return readdirSync(dir)
    .filter((f) => /\.(?:mts|ts|mjs|js)$/.test(f) && f !== "save-waits.ts" && f !== own)
    .filter((f) => saveTimersUsed(readFileSync(join(dir, f), "utf8")).length > 0)
    .sort();
}

/**
 * saveBoundDrift for every script in `dir` that checks saves (assertSaveWaits / slowMoments) or times them (a save
 * timer), plus each save-timing script that never calls assertSaveWaits, as "file: problem" lines (empty when all
 * hold their saves to SAVE_LIMITS).
 */
function saveBoundDriftIn(dir: string): { files: string[]; problems: string[] } {
  const files = [...new Set([...saveTimingScripts(dir), ...saveTimerScripts(dir)])].sort();
  const problems = files.flatMap((f) => {
    const source = readFileSync(join(dir, f), "utf8");
    return [...uncheckedSaveTiming(f, source), ...partialSaveChecks(source), ...saveBoundDrift(source)].map((p) => `${f}: ${p}`);
  });
  return { files, problems };
}

function saveBoundsInUse() {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const all = saveBoundDriftIn(dir);
  for (const f of ["test-rebuild-saves.mts", "test-rebuild-kill.mts", "test-totals-kill.mts"]) {
    assert.ok(all.files.includes(f), `save-timing script ${f} not found (found ${JSON.stringify(all.files)})`);
  }
  assert.ok(!all.files.includes("run-db-tests.mts"), "run-db-tests.mts only reads slow moment lines; it should not be scanned");
  for (const f of ["test-rebuild-fail.mts", "test-rebuild-final-fail.mts", "test-hold-watcher.mts", "test-rebuilds-together.mts"]) {
    assert.ok(all.files.includes(f), `script ${f} times saves or watches holds but was not scanned (found ${JSON.stringify(all.files)})`);
  }
  assert.ok(!all.files.includes("test-event-totals.mts"), "test-event-totals.mts only has a local longestHold; it times no saves");
  assert.deepEqual(all.problems, [], "every script calling assertSaveWaits / slowMoments must judge saves by SAVE_LIMITS");
  // Made-up save-timing scripts next to a copy of a real one: each way of using limits of its own is named.
  const real = readFileSync(join(dir, "test-rebuild-saves.mts"), "utf8");
  const tmp = mkdtempSync(join(tmpdir(), "save-limits-"));
  const fake = (body: string, imports = "SAVE_LIMITS, assertSaveWaits, slowMoments") =>
    `import { ${imports} } from "./save-waits";\n// slowMoments(saves, [], 9000) in a comment is not a call\n${body}\n`;
  try {
    writeFileSync(join(tmp, "test-rebuild-saves.mts"), real);
    writeFileSync(join(tmp, "save-waits.ts"), "export function assertSaveWaits() {}\nexport function slowMoments() {}\n");
    writeFileSync(join(tmp, "run-db-tests.mts"), "const slowMoments = new Map();\nslowMoments.get('x');\n");
    writeFileSync(join(tmp, "test-no-saves.mts"), "// mentions assertSaveWaits only in a comment\nexport {};\n");
    assert.deepEqual(saveBoundDriftIn(tmp), { files: ["test-rebuild-saves.mts"], problems: [] });
    const good = 'assertSaveWaits(saves, holds, `${label} rebuilt`);\nconst ms = slowMoments(saves, holds, SAVE_LIMITS.boundMs);';
    writeFileSync(join(tmp, "test-other-saves.mts"), fake(good));
    let r = saveBoundDriftIn(tmp);
    assert.deepEqual(r, { files: ["test-other-saves.mts", "test-rebuild-saves.mts"], problems: [] });
    const cases: [string, string, string?][] = [
      ["slowMoments(saves, holds, 3000)", "slowMoments(saves, holds, 3000) uses its own bound 3000 instead of SAVE_LIMITS.boundMs"],
      ["slowMoments(saves, holds, SAVE_LIMITS.boundMs + 500)", "uses its own bound SAVE_LIMITS.boundMs + 500"],
      ["slowMoments(saves, holds, (s) => (s.kind === 'a' ? 4000 : 2000))", "uses its own bound (s) => (s.kind === 'a' ? 4000 : 2000)"],
      ["slowMoments(saves, holds, SAVE_LIMITS.boundMs, 5000)", "passes its own gap 5000"],
      ["assertSaveWaits(saves, holds, 'x', 8000)", "takes (saves, holds, label), not 4 arguments"],
      ["if (worst.ms > 8000) throw new Error('slow');", "compares a save time with a hard-coded number (.ms > 8000)"],
      ["assert.ok(10_000 >= worst.ms);", "compares a save time with a hard-coded number (10_000 >= worst.ms)"],
      ["const SAVE_LIMITS = { boundMs: 9000, limitMs: 60_000, momentsAllowed: 9 };", "SAVE_LIMITS is defined locally"],
      ["SAVE_LIMITS.limitMs = 60_000;", "changes SAVE_LIMITS"],
      ["Object.assign(SAVE_LIMITS, { momentsAllowed: 9 });", "changes SAVE_LIMITS"],
      ["function slowMoments(saves) { return []; }", "slowMoments is defined locally"],
      ["console.log(`slow moment (over 9000 ms; x): ...`);", "prints its own slow moment lines"],
      ["assertSaveWaits(saves, holds, 'x');", "imports assertSaveWaits as check; cannot verify", "SAVE_LIMITS, assertSaveWaits as check"],
      ["assertSaveWaits(saves, holds, 'x');", "assertSaveWaits is not imported from ./save-waits", "SAVE_LIMITS"],
    ];
    for (const [line, expected, imports] of cases) {
      writeFileSync(join(tmp, "test-other-saves.mts"), fake(`${good}\n${line}`, imports));
      r = saveBoundDriftIn(tmp);
      assert.ok(
        r.problems.length > 0 && r.problems.every((p) => p.startsWith("test-other-saves.mts: ")) && r.problems.some((p) => p.includes(expected)),
        `"${line}" not caught as "${expected}": ${JSON.stringify(r.problems)}`,
      );
    }
    // A script that only calls slowMoments (never assertSaveWaits) is found and checked too.
    writeFileSync(join(tmp, "test-other-saves.mts"), 'import { slowMoments } from "./save-waits";\nconst m = slowMoments(saves, [], 2500);\n');
    assert.deepEqual(saveBoundDriftIn(tmp).problems, [
      "test-other-saves.mts: slowMoments(saves, [], 2500) uses its own bound 2500 instead of SAVE_LIMITS.boundMs",
    ]);
    // A script that times saves (HoldWatcher, TimedSave, longestHold) but never runs them through assertSaveWaits
    // is found and named, however it reaches the save timers; one that does call it, or that times page reads
    // (assertReadWaits), passes. A local variable called longestHold is not a save timer.
    const timed = (imports: string, body: string) =>
      `import { ${imports} } from "./save-waits";\nconst saves: TimedSave[] = [];\n${body}\n`;
    const record = "const watcher = new HoldWatcher(process.env.DATABASE_URL);\nsaves.push({ kind: 'new', start: 0, ms: 45_000 });";
    const unchecked: [string, string, string][] = [
      ["no check at all", timed("HoldWatcher, type TimedSave", record), "HoldWatcher, TimedSave"],
      ["imported, never called", timed("HoldWatcher, assertSaveWaits, type TimedSave", `${record}\n// assertSaveWaits(saves, watcher.list(), 'x');`), "HoldWatcher, TimedSave"],
      ["longest hold only", 'import { longestHold } from "./save-waits";\nconst l = longestHold(holds);\nif (l) console.log(l.rebuild);\n', "longestHold"],
      ["only slowMoments", timed("SAVE_LIMITS, slowMoments, type TimedSave", "const m = slowMoments(saves, [], SAVE_LIMITS.boundMs);"), "TimedSave"],
      ["namespace import", 'import * as sw from "./save-waits";\nconst w = new sw.HoldWatcher(url);\nconst saves: sw.TimedSave[] = [];\n', "HoldWatcher, TimedSave"],
      ["renamed import", 'import { HoldWatcher as Watcher } from "./save-waits";\nconst w = new Watcher(url);\n', "HoldWatcher"],
    ];
    for (const [what, body, timers] of unchecked) {
      writeFileSync(join(tmp, "test-other-saves.mts"), body);
      r = saveBoundDriftIn(tmp);
      assert.ok(r.files.includes("test-other-saves.mts"), `save timing "${what}" not scanned: ${JSON.stringify(r.files)}`);
      assert.ok(
        r.problems.includes(`test-other-saves.mts: times saves (${timers}) but never calls assertSaveWaits, so its saves are never held to SAVE_LIMITS`),
        `save timing "${what}" without assertSaveWaits not caught: ${JSON.stringify(r.problems)}`,
      );
    }
    // Checking page reads with assertReadWaits does not excuse saves recorded alongside them: each way of recording
    // saves is named, while the reads alone (timed by the shared helpers, as in test-rebuilds-together) pass.
    const reads =
      'const watcher = new HoldWatcher(process.env.DATABASE_URL);\nconst reads = await timePageRounds(PAGES, kinds);\n' +
      'const boundOf = (r: TimedSave) => 900;\nfor (const { start, ms } of reads) console.log(start, ms);\n' +
      'assertReadWaits(reads, watcher.list(), boundOf, "x");';
    const readImports = "HoldWatcher, assertReadWaits, timePageRounds, type TimedSave";
    const savesBesideReads: [string, string, string][] = [
      ["typed array", `import { ${readImports} } from "./save-waits";\nconst saves: TimedSave[] = [];\n${reads}\nsaves.push(await timeSave());\n`, "saves"],
      ["Array<TimedSave>", `import { ${readImports} } from "./save-waits";\nlet saves: Array<TimedSave> = [];\n${reads}\n`, "saves"],
      ["cast", `import { ${readImports} } from "./save-waits";\nconst saves = [] as TimedSave[];\n${reads}\n`, "saves"],
      ["namespace type", `import { ${readImports} } from "./save-waits";\nimport type * as sw from "./save-waits";\nconst saves: sw.TimedSave[] = [];\n${reads}\n`, "saves"],
      ["untyped saves", `import { ${readImports} } from "./save-waits";\nconst saves = [];\n${reads}\nconst t = performance.now();\nsaves.push({ kind: "new", start: t, ms: performance.now() - t });\n`, '{ kind: "new", start: t, ms: performance.now() - t }'],
      ["shorthand", `import { ${readImports} } from "./save-waits";\nconst saves = [];\n${reads}\nsaves.push({ kind, start, ms });\n`, "{ kind, start, ms }"],
      ["passed to assertReadWaits", timed(readImports, `${record}\nassertReadWaits(saves, watcher.list(), () => 900, "x");`), "saves, { kind: 'new', start: 0, ms: 45_000 }"],
    ];
    for (const [what, body, records] of savesBesideReads) {
      writeFileSync(join(tmp, "test-other-saves.mts"), body);
      r = saveBoundDriftIn(tmp);
      assert.ok(r.files.includes("test-other-saves.mts"), `saves beside reads "${what}" not scanned: ${JSON.stringify(r.files)}`);
      assert.ok(
        r.problems.includes(
          `test-other-saves.mts: records saves (${records}) besides its page reads but never calls assertSaveWaits; ` +
            "assertReadWaits checks only the reads, so its saves are never held to SAVE_LIMITS",
        ),
        `saves beside reads "${what}" without assertSaveWaits not caught: ${JSON.stringify(r.problems)}`,
      );
    }
    const passing: [string, string][] = [
      ["checked", timed("HoldWatcher, assertSaveWaits, type TimedSave", `${record}\nassertSaveWaits(saves, watcher.list(), "x");`)],
      ["page reads", `import { ${readImports} } from "./save-waits";\n${reads}\n`],
      [
        "page reads and checked saves",
        `import { ${readImports}, assertSaveWaits } from "./save-waits";\nconst saves: TimedSave[] = [];\n${reads}\nassertSaveWaits(saves, watcher.list(), "x");\n`,
      ],
      ["test-rebuilds-together", readFileSync(join(dir, "test-rebuilds-together.mts"), "utf8")],
    ];
    for (const [what, body] of passing) {
      writeFileSync(join(tmp, "test-other-saves.mts"), body);
      assert.deepEqual(saveBoundDriftIn(tmp).problems, [], `save timing "${what}" wrongly flagged`);
    }
    // A script that calls assertSaveWaits but hands it only some of its timed saves: a second TimedSave[] that is
    // filled and never checked, or a filtered / sliced copy (directly or through a variable) instead of the array.
    const imp = "HoldWatcher, assertSaveWaits, type TimedSave";
    const two = `${record}\nconst slow: TimedSave[] = [];\nslow.push({ kind: 'edit', start: 0, ms: 45_000 });`;
    const partialCases: [string, string, string][] = [
      ["second array never checked", timed(imp, `${two}\nassertSaveWaits(saves, watcher.list(), "x");`), "fills slow (TimedSave[]) but never passes it to assertSaveWaits"],
      ["array filled, another checked", timed(imp, `${record}\nconst other: TimedSave[] = [];\nassertSaveWaits(other, watcher.list(), "x");`), "fills saves (TimedSave[]) but never passes it"],
      ["filtered copy", timed(imp, `${record}\nassertSaveWaits(saves.filter((s) => s.kind !== "new"), watcher.list(), "x");`), "passes only part of its timed saves to assertSaveWaits (saves.filter("],
      ["sliced copy", timed(imp, `${record}\nassertSaveWaits(saves.slice(5), watcher.list(), "x");`), "passes only part of its timed saves to assertSaveWaits (saves.slice(5))"],
      ["filtered through a variable", timed(imp, `${record}\nconst kept = saves.filter((s) => s.kind === "new");\nassertSaveWaits(kept, watcher.list(), "x");`), "(kept = saves.filter("],
      ["sliced spread", timed(imp, `${two}\nassertSaveWaits([...saves, ...slow.slice(1)], watcher.list(), "x");`), "(slow.slice(1))"],
      ["filtered then sorted", timed(imp, `${record}\nassertSaveWaits(saves.filter((s) => s.ms < limit).sort((a, b) => a.start - b.start), watcher.list(), "x");`), "(saves.filter("],
      ["sliced with a fallback", timed(imp, `${record}\nassertSaveWaits(saves.slice(10) ?? [], watcher.list(), "x");`), "(saves.slice(10) ?? [])"],
      ["filtered then concatenated", timed(imp, `${record}\nassertSaveWaits(saves.filter((s) => s.kind === "new").concat([]), watcher.list(), "x");`), "(saves.filter("],
      ["helper result filtered then sorted", timed(imp, `function run() {\n  const mine: TimedSave[] = [];\n  mine.push({ kind: 'new', start: 0, ms: 45_000 });\n  return { mine };\n}\nconst got = run();\nassertSaveWaits(got.mine.filter((s) => s.kind === "new").sort(), [], "x");`), "(got.mine.filter("],
      ["multi-line filter of a helper's saves", timed(imp, `function run() {\n  const mine: TimedSave[] = [];\n  mine.push({ kind: 'new', start: 0, ms: 45_000 });\n  return { mine };\n}\nconst got = run();\nconst kept = got.mine.filter(\n  (s) => s.kind === "new",\n);\nassertSaveWaits(kept, [], "x");`), "(kept = got.mine.filter("],
      ["multi-line chained filter", timed(imp, `${record}\nconst kept = saves\n  .filter((s) => s.kind === "new");\nassertSaveWaits(kept, watcher.list(), "x");`), "(kept = saves .filter("],
      ["sliced spread with two arguments", timed(imp, `${two}\nassertSaveWaits([...saves, ...slow.slice(0, 1)], watcher.list(), "x");`), "(slow.slice(0, 1))"],
      ["returned, caller filters", timed(imp, `function run() {\n  const mine: TimedSave[] = [];\n  mine.push({ kind: 'new', start: 0, ms: 45_000 });\n  return mine;\n}\nconst got = run().filter((s) => s.kind === "edit");\nassertSaveWaits(got, [], "x");`), "(got = run().filter("],
    ];
    for (const [what, body, expected] of partialCases) {
      writeFileSync(join(tmp, "test-other-saves.mts"), body);
      r = saveBoundDriftIn(tmp);
      assert.ok(
        r.problems.some((p) => p.startsWith("test-other-saves.mts: ") && p.includes(expected)),
        `save timing "${what}" not caught as "${expected}": ${JSON.stringify(r.problems)}`,
      );
    }
    // The same change in a real save-time test is caught.
    const totalsKill = readFileSync(join(dir, "test-totals-kill.mts"), "utf8");
    const sliced = totalsKill.replace("assertSaveWaits(saves.times, holds, label)", "assertSaveWaits(saves.times.slice(10), holds, label)");
    assert.notEqual(sliced, totalsKill, "test-totals-kill.mts no longer calls assertSaveWaits(saves.times, holds, label)");
    writeFileSync(join(tmp, "test-other-saves.mts"), sliced);
    assert.ok(
      saveBoundDriftIn(tmp).problems.some((p) => p.includes("passes only part of its timed saves to assertSaveWaits (saves.times.slice(10))")),
      "a sliced copy in test-totals-kill.mts not caught",
    );
    // Whole arrays reached the way the real tests do it (combined by spreading, returned and then checked) pass.
    const wholeCases: [string, string][] = [
      ["two arrays spread together", timed(imp, `${two}\nconst all = [...saves, ...slow];\nassertSaveWaits(all, watcher.list(), "x");`)],
      ["returned and checked", timed(imp, `function run() {\n  const mine: TimedSave[] = [];\n  mine.push({ kind: 'new', start: 0, ms: 45_000 });\n  return { mine, stop() {} };\n}\nconst got = run();\nassertSaveWaits([...saves, ...got.mine], [], "x");`)],
      ["multi-line spread", timed(imp, `${two}\nconst all = [\n  ...saves,\n  ...slow,\n];\nassertSaveWaits(all, watcher.list(), "x");`)],
      ["spread of a helper call with arguments", timed(imp, `function more(a, b) {\n  const mine: TimedSave[] = [];\n  mine.push({ kind: 'new', start: a, ms: b });\n  return mine;\n}\nassertSaveWaits([...saves, ...more(1, 2)], watcher.list(), "x");`)],
      ["sorted copy is whole", timed(imp, `${record}\nconst ms = saves.map((s) => s.ms).sort();\nassertSaveWaits(saves, watcher.list(), "x");`)],
    ];
    for (const [what, body] of wholeCases) {
      writeFileSync(join(tmp, "test-other-saves.mts"), body);
      assert.deepEqual(saveBoundDriftIn(tmp).problems, [], `save timing "${what}" wrongly flagged`);
    }
    writeFileSync(join(tmp, "test-other-saves.mts"), "const held = [{ ms: 3 }];\nconst longestHold = Math.max(...held.map((h) => h.ms));\n");
    assert.deepEqual(saveBoundDriftIn(tmp), { files: ["test-rebuild-saves.mts"], problems: [] }, "a local longestHold is not a save timer");
    // HoldWatcher's own test uses HoldWatcher without timing saves; once it collects timed saves it is held too.
    rmSync(join(tmp, "test-other-saves.mts"));
    const watcherTest = readFileSync(join(dir, "test-hold-watcher.mts"), "utf8");
    writeFileSync(join(tmp, "test-hold-watcher.mts"), watcherTest);
    assert.deepEqual(saveBoundDriftIn(tmp).problems, [], "test-hold-watcher.mts only checks HoldWatcher itself");
    writeFileSync(join(tmp, "test-hold-watcher.mts"), watcherTest.replace("import { HoldWatcher,", "import { HoldWatcher, type TimedSave,"));
    assert.deepEqual(saveBoundDriftIn(tmp).problems, [
      "test-hold-watcher.mts: times saves (HoldWatcher, TimedSave) but never calls assertSaveWaits, so its saves are never held to SAVE_LIMITS",
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`ok   save-wait check: every save-timing script (${all.files.join(", ")}) judges saves by the limits checked at start`);
}

/**
 * Scripts that time saves without assertSaveWaits / slowMoments, so saveBoundsInUse does not find them:
 * test-hold-slow-save.mts judges one save by HOLD_SLOW_SAVE (save-waits.ts); the load-test scripts only log save and
 * rebuild-step times for reading afterwards (LOAD-TEST.md) and judge nothing.
 */
const OWN_SAVE_TIMERS = ["load-test-rebuilds.mts", "load-test-saves.mts", "test-hold-slow-save.mts"];

/** A time in an expression: `ms`, `…Ms`, `…_MS` (not `ITEMS`), `x.ms`, `performance.now()` / `Date.now()`. */
const isTime = (token: string) => /(?:^|\.)(?:ms|MS|[\w$]*[a-z\d]Ms|[\w$]*_MS)$|\.now\(\)$/.test(token);
/** Also a moment something started or happened (`slowStart`, `releasedAt`), for "time + number" deadlines. */
const isMoment = (token: string) => isTime(token) || /(?:Start|start|At)$/.test(token);
const OPERAND = String.raw`[\w$.]+(?:\(\))?(?:\s*[-+]\s*[\w$.]+(?:\(\))?)*`;

/**
 * Reads a script that times saves on its own (OWN_SAVE_TIMERS) and lists every time limit it sets for itself instead
 * of taking it from save-waits.ts: a constant named …MS / …Ms set to a number, a time compared with a number or with
 * anything not imported from ./save-waits, a hard-coded number of ms added to a time (a deadline), an import under
 * another name, or a save-waits constant changed or read into local copies.
 */
function ownSaveTimerDrift(source: string): string[] {
  const code = codeOf(source);
  const problems: string[] = [];
  const imported = /import\s*\{([^}]*)\}\s*from\s*["']\.\/save-waits["']/.exec(code)?.[1] ?? "";
  const names: string[] = [];
  for (const raw of imported.split(",").map((s) => s.trim().replace(/^type\s+/, "")).filter(Boolean)) {
    if (/\s+as\s+/.test(raw)) problems.push(`imports ${raw}; cannot verify the limits it times saves with`);
    else names.push(raw);
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+((?:[\w$]*_)?MS|[\w$]*[a-z\d]Ms)\s*=\s*(-?\d[\d_.]*)/g)) {
    problems.push(`defines its own time limit ${m[1]} = ${m[2]} instead of taking it from save-waits.ts`);
  }
  for (const name of names) {
    if (new RegExp(`\\b${name}\\s*(?:\\.\\s*\\w+|\\[[^\\]]*\\])\\s*(?:[-+*/]?=(?!=)|\\+\\+|--)|Object\\.(?:assign|defineProperty)\\(\\s*${name}\\b|\\{[^}]*\\}\\s*=\\s*${name}\\b(?![.\\w])`).test(code)) {
      problems.push(`changes ${name} or reads it into local copies`);
    }
  }
  const fromSaveWaits = (side: string) => side.split(/\s*[-+]\s*/).some((t) => names.includes(t.split(".")[0]));
  const literal = (side: string) => side.split(/\s*[-+]\s*/).find((t) => /^\d[\d_.]*$/.test(t));
  for (const m of code.matchAll(new RegExp(`(${OPERAND})\\s*(<=|>=|<|>)\\s*(${OPERAND})`, "g"))) {
    const [, left, op, right] = m;
    const sides = [left, right];
    if (!sides.some((s) => s.split(/\s*[-+]\s*/).some(isTime))) continue;
    if (sides.some(fromSaveWaits)) continue;
    const n = sides.map(literal).find(Boolean);
    problems.push(
      n
        ? `compares a time with a hard-coded number (${left} ${op} ${right}) instead of a limit from save-waits.ts`
        : `compares a time with a limit not from save-waits.ts (${left} ${op} ${right})`,
    );
  }
  for (const m of code.matchAll(/([\w$.]+(?:\(\))?)\s*\+\s*(\d[\d_.]*)\b(?!\s*\*)/g)) {
    if (isMoment(m[1])) problems.push(`adds a hard-coded ${m[2]} ms to ${m[1]} instead of a limit from save-waits.ts`);
  }
  return problems;
}

function ownSaveTimersInUse() {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const sources = new Map(OWN_SAVE_TIMERS.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  for (const [f, source] of sources) {
    assert.ok(/(?:performance|Date)\.now\(\)/.test(codeOf(source)), `${f} no longer times anything; drop it from OWN_SAVE_TIMERS`);
    assert.deepEqual(ownSaveTimerDrift(source).map((p) => `${f}: ${p}`), [], `${f} must take its save-time limits from save-waits.ts`);
  }
  // test-hold-slow-save.mts judges its save by HOLD_SLOW_SAVE, and HOLD_SLOW_SAVE can always catch a queued save.
  assert.match(codeOf(sources.get("test-hold-slow-save.mts")!), /savedMs\s*<\s*HOLD_SLOW_SAVE\.saveBoundMs/);
  assert.deepEqual(checkHoldSlowSave(HOLD_SLOW_SAVE), HOLD_SLOW_SAVE);
  assert.ok(HOLD_SLOW_SAVE.saveBoundMs < SAVE_LIMITS.boundMs, "HOLD_SLOW_SAVE's bound is tighter than SAVE_LIMITS' slow bound");
  for (const [t, expected] of [
    [{ slowMs: 1500, reachByMs: 1000, saveBoundMs: 500 }, "saveBoundMs=500 must be above 0 and below slowMs - reachByMs = 500"],
    [{ slowMs: 1500, reachByMs: 1000, saveBoundMs: 2000 }, "saveBoundMs=2000"],
    [{ slowMs: 1500, reachByMs: 1000, saveBoundMs: 0 }, "saveBoundMs=0"],
    [{ slowMs: 1000, reachByMs: 1000, saveBoundMs: 400 }, "reachByMs=1000 must be below slowMs=1000"],
  ] as const) {
    assert.throws(() => checkHoldSlowSave(t), (err: Error) => err.message.includes(expected), JSON.stringify(t));
  }
  // Each way of setting a limit of its own is named, in every one of the scripts.
  const hold = sources.get("test-hold-slow-save.mts")!;
  const saves = sources.get("load-test-saves.mts")!;
  const rebuilds = sources.get("load-test-rebuilds.mts")!;
  const drifts: [string, string, string | RegExp, string, string][] = [
    ["save bound as a number", hold, "savedMs < HOLD_SLOW_SAVE.saveBoundMs", "savedMs < 400", "hard-coded number (savedMs < 400)"],
    ["save bound as a local constant", hold, "savedMs < HOLD_SLOW_SAVE.saveBoundMs", "savedMs < SAVE_BOUND_MS", "limit not from save-waits.ts (savedMs < SAVE_BOUND_MS)"],
    ["local constant", hold, "const ITEMS = 200;", "const ITEMS = 200;\nconst SAVE_BOUND_MS = 400;", "own time limit SAVE_BOUND_MS = 400"],
    ["looser bound", hold, "savedMs < HOLD_SLOW_SAVE.saveBoundMs", "savedMs < 2 * 1000", "hard-coded number"],
    ["reach deadline", hold, "slowStart + HOLD_SLOW_SAVE.reachByMs", "slowStart + 1000", "hard-coded 1000 ms to slowStart"],
    ["slow save length", hold, "slowStart + HOLD_SLOW_SAVE.slowMs", "slowStart + 1500", "hard-coded 1500 ms to slowStart"],
    ["local copies", hold, "import { HOLD_SLOW_SAVE } from \"./save-waits\";", "import { HOLD_SLOW_SAVE } from \"./save-waits\";\nconst { saveBoundMs } = HOLD_SLOW_SAVE;", "changes HOLD_SLOW_SAVE or reads it into local copies"],
    ["changed", hold, "import { HOLD_SLOW_SAVE } from \"./save-waits\";", "import { HOLD_SLOW_SAVE } from \"./save-waits\";\nHOLD_SLOW_SAVE.saveBoundMs = 2000;", "changes HOLD_SLOW_SAVE"],
    ["renamed import", hold, "import { HOLD_SLOW_SAVE } from \"./save-waits\";", "import { HOLD_SLOW_SAVE as H } from \"./save-waits\";", "imports HOLD_SLOW_SAVE as H"],
    ["load-test save judged", saves, "ms = Math.round(ms);", "ms = Math.round(ms);\n  if (ms > 3000) error ||= \"slow\";", "hard-coded number (ms > 3000)"],
    ["load-test row judged", saves, "ms = Math.round(ms);", "ms = Math.round(ms);\n  const slow = { ms }.ms >= SLOW_SAVE_MS;", "limit not from save-waits.ts"],
    ["load-test step judged", rebuilds, "const out = await orig.apply(this, args);", "const out = await orig.apply(this, args);\n      if (performance.now() - started > 2_000) console.error(\"slow\");", "hard-coded number"],
    ["load-test constant", rebuilds, "const pool = createPool(url);", "const STEP_LIMIT_MS = 2000;\nconst pool = createPool(url);", "own time limit STEP_LIMIT_MS = 2000"],
  ];
  for (const [what, source, from, to, expected] of drifts) {
    const changed = source.replace(from, to);
    assert.notEqual(changed, source, `drift "${what}": the script no longer has ${from}`);
    const found = ownSaveTimerDrift(changed);
    assert.ok(found.some((p) => p.includes(expected)), `drift "${what}" not caught as "${expected}": ${JSON.stringify(found)}`);
  }
  // A mention in a comment is not code.
  assert.deepEqual(ownSaveTimerDrift(`${hold}\n// savedMs < 400 was the old bound\n`), []);
  console.log(`ok   save-wait check: the scripts timing saves on their own (${OWN_SAVE_TIMERS.join(", ")}) set no time limits of their own`);
}

/** Runs assertSaveWaits, returning what it printed and the error it threw (if any). */
function run(saves: TimedSave[], holds: Hold[], label = "made-up scenario") {
  const printed: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void printed.push(args.join(" "));
  try {
    assertSaveWaits(saves, holds, label);
    return { printed, error: null as Error | null };
  } catch (err) {
    return { printed, error: err as Error };
  } finally {
    console.log = log;
  }
}

const fast = Array.from({ length: 50 }, (_, i) => save("check-out", i * 100, 40 + (i % 7) * 10));

function defaultLimits() {
  assert.deepEqual(SAVE_LIMITS, { boundMs: 2000, limitMs: 5000, momentsAllowed: 1 });
  assert.deepEqual(PAGE_LIMITS, { limitExtraMs: 3000, momentMs: 5000, gapMs: 150, momentsAllowed: 1 });
  assert.equal(
    describeSaveLimits(),
    "save-time limits: slow bound 2000 ms, hard limit 5000 ms, slow moments allowed 1 (all defaults)",
  );

  // Nothing slow (or nothing at all): passes, prints nothing.
  assert.deepEqual(run(fast, []), { printed: [], error: null });
  assert.deepEqual(run([], [hold("events", 0, 10_000)]), { printed: [], error: null });
  // Exactly at the bound is not slow.
  assert.equal(slowMoments([save("a", 0, 2000)], [], 2000).length, 0);

  // Overlapping slow saves (an environment stall hitting the saves in flight together) are one moment, even
  // when chained: b starts inside a, c starts inside b but after a ended. One moment is tolerated.
  const stall = [save("a", 1000, 2500), save("b", 3000, 2200), save("c", 5100, 2100)];
  const ms = slowMoments([...fast, ...stall].reverse(), [], 2000);
  assert.equal(ms.length, 1);
  assert.deepEqual(ms[0].saves.map((s) => s.kind), ["a", "b", "c"]);
  assert.equal(ms[0].from, 1000);
  assert.equal(ms[0].to, 7200);
  const one = run([...fast, ...stall], []);
  assert.equal(one.error, null);
  assert.equal(one.printed.length, 1);
  assert.match(one.printed[0], /slow moment \(over 2000 ms; made-up scenario\): a 2500 ms, b 2200 ms, c 2100 ms; overlapping holds: none seen/);

  // Two separate slow moments fail, naming both and the scenario.
  const twice = run([...fast, save("first", 1000, 2500), save("second", 9000, 2300)], []);
  assert.ok(twice.error, "two separate slow moments must fail");
  assert.match(twice.error.message, /saves went over 2000 ms at 2 separate moments \(at most 1; made-up scenario\)/);
  assert.match(twice.error.message, /first 2500 ms/);
  assert.match(twice.error.message, /second 2300 ms/);
  assert.equal(twice.printed.length, 2);
  // A slow save starting right after the previous one ended is a new moment, not the same one.
  assert.equal(slowMoments([save("x", 0, 2100), save("y", 2101, 2100)], [], 2000).length, 2);

  // One save over the 5 s hard limit fails on its own (a hold that never ends), even as the only slow moment.
  const stuck = run([...fast, save("stuck check-out", 2000, 5001)], [hold("event_totals", 1500, 7500)]);
  assert.ok(stuck.error, "a save over the hard limit must fail");
  assert.match(stuck.error.message, /a save \(stuck check-out\) waited 5001 ms \(limit 5000 ms; made-up scenario\)/);
  assert.match(stuck.error.message, /event_totals held saves 6000 ms/);
  // Exactly at the limit is allowed.
  assert.equal(run([save("edge", 0, 5000)], []).error, null);

  // Holds overlapping a moment are named in the message (rebuild, how long, what it waited on); holds that
  // ended before or started after the moment are not.
  const holds = [
    hold("receipts", 900, 1400, [["DataFileWrite", 5], ["", 2]]), // overlaps the first moment's start
    hold("", 2000, 2600, [["WALSync", 1]]), // inside the first moment, no rebuild key
    hold("field_usage", 100, 999), // ended before it (1000)
    hold("item_summaries", 3500, 4000), // after it ended (3500), before the second
    hold("event_totals", 8000, 9500, [["WALWrite", 4]]), // overlaps the second moment
  ];
  const named = run([...fast, save("first", 1000, 2500), save("second", 9000, 2300)], holds);
  assert.ok(named.error);
  const [firstLine, secondLine] = named.error.message.split("\n").slice(1);
  assert.match(firstLine, /first 2500 ms; overlapping holds: receipts held saves 500 ms \(DataFileWrite×5 running×2\); \(no rebuild key\) held saves 600 ms \(WALSync×1\)$/);
  assert.match(secondLine, /second 2300 ms; overlapping holds: event_totals held saves 1500 ms \(WALWrite×4\)$/);
  assert.doesNotMatch(named.error.message, /field_usage|item_summaries/);
  assert.match(named.printed[0], /receipts held saves 500 ms/);
  assert.match(named.printed[1], /event_totals held saves 1500 ms/);

  console.log("ok   save-wait check: default limits (one moment tolerated, two fail, 5 s limit, holds named)");
}

function overriddenLimits() {
  // TEST_SAVE_BOUND_MS=1000, TEST_SAVE_LIMIT_MS=3000, TEST_SLOW_MOMENTS=2
  assert.deepEqual(SAVE_LIMITS, { boundMs: 1000, limitMs: 3000, momentsAllowed: 2 });
  assert.deepEqual(PAGE_LIMITS, { limitExtraMs: 2000, momentMs: 4000, gapMs: 150, momentsAllowed: 0 });
  assert.equal(
    describeSaveLimits(),
    "save-time limits: slow bound 1000 ms [CHANGED by TEST_SAVE_BOUND_MS; default 2000 ms], " +
      "hard limit 3000 ms [CHANGED by TEST_SAVE_LIMIT_MS; default 5000 ms], " +
      "slow moments allowed 2 [CHANGED by TEST_SLOW_MOMENTS; default 1] (3 changed from the defaults)",
  );

  // The bound: 1.5 s saves are slow now; two separate moments are allowed, a third fails.
  const two = run([...fast, save("a", 0, 1500), save("b", 5000, 1500)], []);
  assert.equal(two.error, null);
  assert.equal(two.printed.length, 2);
  assert.match(two.printed[0], /over 1000 ms/);
  const three = run([...fast, save("a", 0, 1500), save("b", 5000, 1500), save("c", 9000, 1200)], []);
  assert.ok(three.error, "three moments must fail when two are allowed");
  assert.match(three.error.message, /saves went over 1000 ms at 3 separate moments \(at most 2;/);

  // The limit: 3.5 s now fails although it is under the default 5 s.
  const over = run([save("slow", 0, 3500)], []);
  assert.ok(over.error, "a save over the overridden limit must fail");
  assert.match(over.error.message, /waited 3500 ms \(limit 3000 ms;/);

  console.log("ok   save-wait check: env overrides honoured");
}

function zeroMoments() {
  // TEST_SLOW_MOMENTS=0: even one slow moment fails.
  assert.equal(SAVE_LIMITS.momentsAllowed, 0);
  // Only the overridden value is marked; the others read as defaults.
  assert.equal(
    describeSaveLimits(),
    "save-time limits: slow bound 2000 ms, hard limit 5000 ms, " +
      "slow moments allowed 0 [CHANGED by TEST_SLOW_MOMENTS; default 1] (1 changed from the defaults)",
  );
  const one = run([...fast, save("a", 0, 2500)], []);
  assert.ok(one.error, "one slow moment must fail when none are allowed");
  assert.match(one.error.message, /at 1 separate moments \(at most 0;/);
  console.log("ok   save-wait check: TEST_SLOW_MOMENTS=0 fails on any slow moment");
}

function limitParsing() {
  // Unset or blank: the default. Plain numbers (with stray spaces) are taken as they are.
  assert.equal(readLimit("TEST_SAVE_LIMIT_MS", undefined, 5000), 5000);
  assert.equal(readLimit("TEST_SAVE_LIMIT_MS", "", 5000), 5000);
  assert.equal(readLimit("TEST_SAVE_LIMIT_MS", "  ", 5000), 5000);
  assert.equal(readLimit("TEST_SAVE_LIMIT_MS", " 3000 ", 5000), 3000);
  assert.equal(readLimit("TEST_SAVE_BOUND_MS", "1500.5", 2000), 1500.5);
  assert.equal(readLimit("TEST_SLOW_MOMENTS", "0", 1, true), 0);
  // Typos, negatives, infinities and (for moments) fractions are refused with the variable and value named.
  for (const [name, raw, whole] of [
    ["TEST_SAVE_LIMIT_MS", "5s", false],
    ["TEST_SAVE_LIMIT_MS", "-1", false],
    ["TEST_SAVE_BOUND_MS", "abc", false],
    ["TEST_SAVE_BOUND_MS", "Infinity", false],
    ["TEST_SAVE_BOUND_MS", "2,000", false],
    ["TEST_SLOW_MOMENTS", "one", true],
    ["TEST_SLOW_MOMENTS", "1.5", true],
    ["TEST_SLOW_MOMENTS", "-2", true],
  ] as const) {
    assert.throws(
      () => readLimit(name, raw, 1, whole),
      (err: Error) => err.message.startsWith(`${name}=${JSON.stringify(raw)} is not a valid save-time limit`),
      `${name}=${raw} must be refused`,
    );
  }
  // A slow bound at or above the hard limit would make the slow-moment check unable to catch anything.
  assert.deepEqual(checkLimits({ boundMs: 4999, limitMs: 5000 }), { boundMs: 4999, limitMs: 5000 });
  for (const [boundMs, limitMs] of [[5000, 5000], [6000, 5000], [2000, 1500], [0, 0]]) {
    assert.throws(
      () => checkLimits({ boundMs, limitMs }),
      (err: Error) => err.message.startsWith(`TEST_SAVE_BOUND_MS=${boundMs} must be below TEST_SAVE_LIMIT_MS=${limitMs}`),
      `bound ${boundMs} with limit ${limitMs} must be refused`,
    );
  }
  // Limits loosened past the ceilings (30 s hard limit, 3 slow moments) are refused unless opted in.
  assert.deepEqual(checkLimits({ boundMs: 2000, limitMs: 30_000, momentsAllowed: 3 }), { boundMs: 2000, limitMs: 30_000, momentsAllowed: 3 });
  assert.throws(
    () => checkLimits({ boundMs: 2000, limitMs: 30_001, momentsAllowed: 1 }),
    /^Error: TEST_SAVE_LIMIT_MS=30001 is over the 30000 ms ceiling.*set TEST_SAVE_LIMITS_LOOSE=1 if this loosening is intended/,
  );
  assert.throws(
    () => checkLimits({ boundMs: 2000, limitMs: 5000, momentsAllowed: 4 }),
    /^Error: TEST_SLOW_MOMENTS=4 is over the ceiling of 3.*set TEST_SAVE_LIMITS_LOOSE=1 if this loosening is intended/,
  );
  assert.deepEqual(checkLimits({ boundMs: 2000, limitMs: 600_000, momentsAllowed: 1000 }, true), { boundMs: 2000, limitMs: 600_000, momentsAllowed: 1000 });
  // The opt-in does not excuse contradictory limits.
  assert.throws(() => checkLimits({ boundMs: 700_000, limitMs: 600_000 }, true), /must be below/);
  // The opt-in itself: unset/blank is no, 1 is yes, anything else is refused.
  assert.equal(readLooseOptIn(undefined), false);
  assert.equal(readLooseOptIn(" "), false);
  assert.equal(readLooseOptIn(" 1 "), true);
  for (const raw of ["0", "true", "yes", "2"]) {
    assert.throws(() => readLooseOptIn(raw), (err: Error) => err.message.startsWith(`TEST_SAVE_LIMITS_LOOSE=${JSON.stringify(raw)} is not valid`));
  }
  // A hard limit the tests' phase waits would cut short is refused, with or without the opt-in.
  assert.equal(SAVE_PHASE_WAIT_MS, 120_000);
  assert.deepEqual(checkSaveTimeouts({ limitMs: 119_999 }), { limitMs: 119_999 });
  for (const limitMs of [120_000, 600_000]) {
    assert.throws(
      () => checkSaveTimeouts({ limitMs }),
      (err: Error) => err.message.startsWith(`TEST_SAVE_LIMIT_MS=${limitMs} must be below 120000 (SAVE_PHASE_WAIT_MS)`),
      `hard limit ${limitMs} must be refused`,
    );
  }
  // Page-load limits under which one of assertReadWaits' checks could never fire are refused too.
  const page = (limitExtraMs: number, momentMs: number, momentsAllowed: number) => ({ limitExtraMs, momentMs, momentsAllowed });
  for (const ok of [page(3000, 5000, 1), page(9699, 29_999, 1), page(0, 301, 1), page(3000, 0, 0), page(3000, 300, 0), page(3000, 5000, 2)]) {
    assert.deepEqual(checkPageLimits(ok), ok);
  }
  for (const [limits, start] of [
    [page(9700, 5000, 1), "TEST_PAGE_LIMIT_EXTRA_MS=9700 must be below 9700"],
    [page(20_000, 5000, 1), "TEST_PAGE_LIMIT_EXTRA_MS=20000 must be below 9700"],
    // Phase 1 times only PAGE_PHASE1_ROUNDS rounds, so a moment limit it cannot reach is refused even though
    // phase 2 (two minutes) could reach it.
    [page(3000, 30_000, 1), "TEST_PAGE_MOMENT_MS=30000 must be below 30000: no slow moment in phase 1"],
    [page(3000, 100_000, 1), "TEST_PAGE_MOMENT_MS=100000 must be below 30000: no slow moment in phase 1"],
    [page(3000, 130_000, 1), "TEST_PAGE_MOMENT_MS=130000 must be below 30000"],
    [page(3000, 300, 1), "TEST_PAGE_MOMENT_MS=300 must be above 300 with TEST_PAGE_SLOW_MOMENTS=1"],
    [page(3000, 0, 2), "TEST_PAGE_MOMENT_MS=0 must be above 300 with TEST_PAGE_SLOW_MOMENTS=2"],
    // Phase 1 times only PAGE_PHASE1_ROUNDS rounds (at most one slow moment each), so tolerating that many
    // moments or more means phase 1 could never fail on too many separate slow moments.
    [page(3000, 5000, 3), "TEST_PAGE_SLOW_MOMENTS=3 must be below 3: phase 1"],
    [page(3000, 5000, 1000), "TEST_PAGE_SLOW_MOMENTS=1000 must be below 3: phase 1"],
  ] as const) {
    assert.throws(
      () => checkPageLimits(limits),
      (err: Error) => err.message.startsWith(start),
      `page limits ${JSON.stringify(limits)} must be refused`,
    );
  }
  // The test's phases must run as PAGE_PHASES assumes: phase 1 exactly PAGE_PHASE1_ROUNDS back-to-back rounds,
  // counted from the recorded reads (2 pages per round here), not from what the test says it ran.
  const [p1, p2] = PAGE_PHASES;
  const rounds = (n: number, readMs: number, gapMs = 0) =>
    Array.from({ length: n }, (_, i) => [save("dashboard", i * (readMs + gapMs), readMs), save("receipts", i * (readMs + gapMs), readMs)]).flat();
  assert.equal(assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS, 40)), PAGE_PHASE1_ROUNDS);
  assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS, PAGE_READ_TIMEOUT_MS)); // every read at the timeout
  // Fewer or extra fast rounds fail on the count alone, well within the span.
  assert.throws(() => assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS + 1, 40)), /^Error: phase 1 .* timed 4 rounds of page reads, but PAGE_PHASES assumes 3/);
  assert.throws(() => assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS - 1, 40)), /^Error: phase 1 .* timed 2 rounds of page reads, but PAGE_PHASES assumes 3/);
  assert.throws(() => assertPhaseSpan(p1, 2, []), /timed 0 rounds/);
  // A round that did not record every page is refused rather than miscounted.
  assert.throws(() => assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS, 40).slice(1)), /recorded 5 page reads, not whole rounds of 2 pages/);
  // A sleep between phase 1's rounds stretches the phase past what checkPageLimits allowed for.
  assert.throws(() => assertPhaseSpan(p1, 2, rounds(PAGE_PHASE1_ROUNDS, 40, 20_000)), /^Error: phase 1 .* timed page reads over 40120 ms, but PAGE_PHASES assumes at most 30000 ms/);
  // Phase 2 has no set round count, only its deadline plus one last read.
  assert.equal(assertPhaseSpan(p2, 2, rounds(5000, 20, 4)), 5000);
  assert.throws(() => assertPhaseSpan(p2, 1, [save("dashboard", 0, 20), save("dashboard", p2.longestMomentMs, 20)]), /^Error: phase 2 .* PAGE_PHASES assumes at most 130000 ms/);
  console.log("ok   save-wait check: limit values parsed, typos, contradictory and over-ceiling limits refused");
}

function looseLimits() {
  // TEST_SAVE_LIMIT_MS=100000, TEST_SLOW_MOMENTS=1000, TEST_SAVE_LIMITS_LOOSE=1: taken as given, and the checks
  // use them (a 100 s limit is honoured, not capped; it is still below SAVE_PHASE_WAIT_MS).
  assert.equal(LOOSE_LIMITS, true);
  assert.deepEqual(SAVE_LIMITS, { boundMs: 2000, limitMs: 100_000, momentsAllowed: 1000 });
  assert.equal(run([save("slow", 0, 60_000)], []).error, null);
  console.log("ok   save-wait check: TEST_SAVE_LIMITS_LOOSE=1 allows limits past the ceilings");
}

const mode = process.env.SAVE_WAITS_TEST_MODE;
if (mode === "default") defaultLimits();
else if (mode === "loose") looseLimits();
else if (mode === "loose-warning") process.exit(0); // only the warning printed at import is checked
else if (mode === "override") overriddenLimits();
else if (mode === "zero") zeroMoments();
else if (mode?.startsWith("bad-")) {
  // Importing save-waits.ts must already have stopped this process; getting here means a bad value got through.
  console.error(`bad limit accepted: ${JSON.stringify({ SAVE_LIMITS, PAGE_LIMITS })}`);
  process.exit(0);
} else {
  limitParsing();
  await pageLimitsInUse();
  saveLimitsInUse();
  saveBoundsInUse();
  ownSaveTimersInUse();
  const self = fileURLToPath(import.meta.url);
  const base = { ...process.env };
  delete base.TEST_SAVE_BOUND_MS;
  delete base.TEST_SAVE_LIMIT_MS;
  delete base.TEST_SLOW_MOMENTS;
  delete base.TEST_PAGE_LIMIT_EXTRA_MS;
  delete base.TEST_PAGE_MOMENT_MS;
  delete base.TEST_PAGE_SLOW_MOMENTS;
  delete base.TEST_SAVE_LIMITS_LOOSE;
  const setups: Record<string, Record<string, string>> = {
    default: {},
    override: {
      TEST_SAVE_BOUND_MS: "1000",
      TEST_SAVE_LIMIT_MS: "3000",
      TEST_SLOW_MOMENTS: "2",
      TEST_PAGE_LIMIT_EXTRA_MS: " 2000 ",
      TEST_PAGE_MOMENT_MS: "4000",
      TEST_PAGE_SLOW_MOMENTS: "0",
    },
    zero: { TEST_SLOW_MOMENTS: "0" },
    loose: { TEST_SAVE_LIMIT_MS: "100000", TEST_SLOW_MOMENTS: "1000", TEST_SAVE_LIMITS_LOOSE: "1" },
  };
  for (const [name, env] of Object.entries(setups)) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, ...env, SAVE_WAITS_TEST_MODE: name },
      stdio: "inherit",
    });
    if (r.status !== 0) {
      console.error(`save-wait check tests failed (${name} limits)`);
      process.exit(1);
    }
  }
  // A typo in any limit stops a test run that uses SAVE_LIMITS or PAGE_LIMITS, naming the variable and the
  // value, instead of turning into NaN (which every save-time or page-load comparison would let through).
  const bad: [string, string, string][] = [
    ["TEST_SAVE_BOUND_MS", "2s", "save-time limit"],
    ["TEST_SAVE_LIMIT_MS", "5s", "save-time limit"],
    ["TEST_SAVE_LIMIT_MS", "-5000", "save-time limit"],
    ["TEST_SLOW_MOMENTS", "one", "save-time limit"],
    ["TEST_PAGE_LIMIT_EXTRA_MS", "3s", "page-load limit"],
    ["TEST_PAGE_LIMIT_EXTRA_MS", "-1", "page-load limit"],
    ["TEST_PAGE_MOMENT_MS", "5 sec", "page-load limit"],
    ["TEST_PAGE_MOMENT_MS", "Infinity", "page-load limit"],
    ["TEST_PAGE_SLOW_MOMENTS", "one", "page-load limit"],
    ["TEST_PAGE_SLOW_MOMENTS", "1.5", "page-load limit"],
  ];
  for (const [name, value, kind] of bad) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, [name]: value, SAVE_WAITS_TEST_MODE: `bad-${name}` },
      encoding: "utf8",
    });
    const out = `${r.stdout}${r.stderr}`;
    if (r.status === 0 || !out.includes(`${name}=${JSON.stringify(value)} is not a valid ${kind}`)) {
      console.error(`save-wait check tests failed: ${name}=${value} was not refused (exit ${r.status}):\n${out}`);
      process.exit(1);
    }
  }
  console.log("ok   save-wait check: a typo in a limit stops the run with a clear message");
  // A slow bound at or above the hard limit (set directly, or by lowering the limit under the default bound)
  // stops the run naming both values, instead of leaving a slow-moment check that can never fail.
  const contradictory: [Record<string, string>, string][] = [
    [{ TEST_SAVE_BOUND_MS: "6000" }, "TEST_SAVE_BOUND_MS=6000 must be below TEST_SAVE_LIMIT_MS=5000"],
    [{ TEST_SAVE_BOUND_MS: "5000" }, "TEST_SAVE_BOUND_MS=5000 must be below TEST_SAVE_LIMIT_MS=5000"],
    [{ TEST_SAVE_LIMIT_MS: "1500" }, "TEST_SAVE_BOUND_MS=2000 must be below TEST_SAVE_LIMIT_MS=1500"],
  ];
  for (const [env, expected] of contradictory) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, ...env, SAVE_WAITS_TEST_MODE: "bad-contradictory" },
      encoding: "utf8",
    });
    const out = `${r.stdout}${r.stderr}`;
    if (r.status === 0 || !out.includes(expected)) {
      console.error(`save-wait check tests failed: ${JSON.stringify(env)} was not refused (exit ${r.status}):\n${out}`);
      process.exit(1);
    }
  }
  console.log("ok   save-wait check: a slow bound at or above the hard limit stops the run with a clear message");
  // run-db-tests.mts prints the limits in use once, at the top of the log, before touching the database: point it
  // at a server that refuses connections (the run then fails at its first query, after the line is out).
  const runner = fileURLToPath(new URL("./run-db-tests.mts", import.meta.url));
  const noServer = "postgres://nobody@127.0.0.1:1/none";
  const runnerCases: [Record<string, string>, string[], string | null][] = [
    [{}, [], "save-time limits: slow bound 2000 ms, hard limit 5000 ms, slow moments allowed 1 (all defaults)"],
    [
      { TEST_SAVE_LIMIT_MS: "8000" },
      ["test-rebuild-kill"],
      "save-time limits: slow bound 2000 ms, hard limit 8000 ms [CHANGED by TEST_SAVE_LIMIT_MS; default 5000 ms], " +
        "slow moments allowed 1 (1 changed from the defaults)",
    ],
    // A run of tests that never time saves says nothing about save limits.
    [{ TEST_SAVE_LIMIT_MS: "8000" }, ["test-receipts"], null],
  ];
  for (const [env, args, expected] of runnerCases) {
    const r = spawnSync(process.execPath, ["--import", "tsx", runner, ...args], {
      env: { ...base, ...env, DATABASE_URL: noServer },
      encoding: "utf8",
    });
    const lines = `${r.stdout}`.split("\n").filter((l) => l.includes("save-time limits"));
    const ok = expected === null ? lines.length === 0 : lines.length === 1 && lines[0] === `run-db-tests: ${expected}`;
    if (!ok) {
      console.error(
        `save-wait check tests failed: run-db-tests ${JSON.stringify(env)} ${args.join(" ")} printed ` +
          `${JSON.stringify(lines)}, expected ${JSON.stringify(expected)}:\n${r.stdout}${r.stderr}`,
      );
      process.exit(1);
    }
  }
  console.log("ok   save-wait check: run-db-tests prints the limits in use once, marking overrides");
  // Limits loosened past the ceilings (without the opt-in, or with a mistyped one) stop the run naming the value,
  // the ceiling and the opt-in, instead of leaving checks that can effectively never fail.
  const tooLoose: [Record<string, string>, string][] = [
    [{ TEST_SAVE_LIMIT_MS: "600000" }, "TEST_SAVE_LIMIT_MS=600000 is over the 30000 ms ceiling"],
    [{ TEST_SAVE_LIMIT_MS: "30001" }, "TEST_SAVE_LIMIT_MS=30001 is over the 30000 ms ceiling"],
    [{ TEST_SLOW_MOMENTS: "1000" }, "TEST_SLOW_MOMENTS=1000 is over the ceiling of 3"],
    [{ TEST_SLOW_MOMENTS: "4" }, "TEST_SLOW_MOMENTS=4 is over the ceiling of 3"],
    [{ TEST_SAVE_LIMIT_MS: "600000", TEST_SAVE_LIMITS_LOOSE: "0" }, 'TEST_SAVE_LIMITS_LOOSE="0" is not valid'],
    [{ TEST_SLOW_MOMENTS: "1000", TEST_SAVE_LIMITS_LOOSE: "yes" }, 'TEST_SAVE_LIMITS_LOOSE="yes" is not valid'],
  ];
  for (const [env, expected] of tooLoose) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, ...env, SAVE_WAITS_TEST_MODE: "bad-too-loose" },
      encoding: "utf8",
    });
    const out = `${r.stdout}${r.stderr}`;
    const optInNamed = expected.startsWith("TEST_SAVE_LIMITS_LOOSE") || out.includes("set TEST_SAVE_LIMITS_LOOSE=1 if this loosening is intended");
    if (r.status === 0 || !out.includes(expected) || !optInNamed) {
      console.error(`save-wait check tests failed: ${JSON.stringify(env)} was not refused (exit ${r.status}):\n${out}`);
      process.exit(1);
    }
  }
  // With the opt-in, the loosened run goes ahead but says so loudly.
  const warned = spawnSync(process.execPath, [...process.execArgv, self], {
    env: { ...base, TEST_SAVE_LIMIT_MS: "100000", TEST_SAVE_LIMITS_LOOSE: "1", SAVE_WAITS_TEST_MODE: "loose-warning" },
    encoding: "utf8",
  });
  if (warned.status !== 0 || !warned.stderr.includes("WARNING: save-time limits loosened past the usual ceilings")) {
    console.error(`save-wait check tests failed: the opted-in loosening was not warned about (exit ${warned.status}):\n${warned.stdout}${warned.stderr}`);
    process.exit(1);
  }
  console.log("ok   save-wait check: limits past the ceilings stop the run unless TEST_SAVE_LIMITS_LOOSE=1, which warns");
  // A hard limit at or past the tests' phase wait stops the run even with the opt-in, naming the value and the wait.
  for (const value of ["120000", "600000"]) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, TEST_SAVE_LIMIT_MS: value, TEST_SAVE_LIMITS_LOOSE: "1", SAVE_WAITS_TEST_MODE: "bad-past-phase-wait" },
      encoding: "utf8",
    });
    const out = `${r.stdout}${r.stderr}`;
    if (r.status === 0 || !out.includes(`TEST_SAVE_LIMIT_MS=${value} must be below 120000 (SAVE_PHASE_WAIT_MS)`)) {
      console.error(`save-wait check tests failed: TEST_SAVE_LIMIT_MS=${value} was not refused (exit ${r.status}):\n${out}`);
      process.exit(1);
    }
  }
  console.log("ok   save-wait check: a hard limit the tests' phase waits would cut short stops the run");
  // Page-load limits that leave a page-load check unable to fire stop the run the same way, naming the variables.
  const contradictoryPages: [Record<string, string>, string][] = [
    [{ TEST_PAGE_LIMIT_EXTRA_MS: "10000" }, "TEST_PAGE_LIMIT_EXTRA_MS=10000 must be below 9700"],
    [{ TEST_PAGE_MOMENT_MS: "600000" }, "TEST_PAGE_MOMENT_MS=600000 must be below 30000"],
    [{ TEST_PAGE_MOMENT_MS: "40000" }, "TEST_PAGE_MOMENT_MS=40000 must be below 30000: no slow moment in phase 1"],
    [{ TEST_PAGE_MOMENT_MS: "200" }, "TEST_PAGE_MOMENT_MS=200 must be above 300 with TEST_PAGE_SLOW_MOMENTS=1"],
    [{ TEST_PAGE_MOMENT_MS: "0", TEST_PAGE_SLOW_MOMENTS: "2" }, "TEST_PAGE_MOMENT_MS=0 must be above 300 with TEST_PAGE_SLOW_MOMENTS=2"],
    [{ TEST_PAGE_SLOW_MOMENTS: "3" }, "TEST_PAGE_SLOW_MOMENTS=3 must be below 3: phase 1"],
    [{ TEST_PAGE_SLOW_MOMENTS: "50" }, "TEST_PAGE_SLOW_MOMENTS=50 must be below 3: phase 1"],
  ];
  for (const [env, expected] of contradictoryPages) {
    const r = spawnSync(process.execPath, [...process.execArgv, self], {
      env: { ...base, ...env, SAVE_WAITS_TEST_MODE: "bad-contradictory-pages" },
      encoding: "utf8",
    });
    const out = `${r.stdout}${r.stderr}`;
    if (r.status === 0 || !out.includes(expected)) {
      console.error(`save-wait check tests failed: ${JSON.stringify(env)} was not refused (exit ${r.status}):\n${out}`);
      process.exit(1);
    }
  }
  console.log("ok   save-wait check: page-load limits that leave a check unable to fire stop the run with a clear message");
  console.log("save-wait check tests passed");
}
