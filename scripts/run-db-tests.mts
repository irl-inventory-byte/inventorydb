// Runs the database tests against a throwaway scratch database, never the dev database at DATABASE_URL.
// Creates a new database on the same server, applies db/schema.sql to it, runs each test with DATABASE_URL
// pointing at it, and drops it at the end (also when a test fails or the run is interrupted).
// Scratch databases left by a run that was killed outright (kill -9) are dropped by a later run once they are
// a few hours old (younger ones may belong to a run still going). Skipped without DATABASE_URL.
// Optional arguments name the tests to run (e.g. `tsx scripts/run-db-tests.mts test-hold-slow-save`); default: all.
// The rebuild tests tolerate one "slow moment" (saves over the usual bound) per scenario and print each one
// (save-waits.ts). Their output is passed through as is, and the slow moment lines are also collected so the
// run ends with a summary (count per test, longest save and longest hold with its rebuild) even when it
// passes: a creeping rise in slow moments shows up here before it turns into failures.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parseSlowMoment, type ParsedSlowMoment } from "./save-waits";

const TESTS = ["test-pool-errors", "test-qc-send", "test-event-totals", "test-fo-checkouts", "test-item-summaries", "test-receipts", "test-hold-watcher", "test-rebuild-saves", "test-rebuild-fail", "test-rebuild-final-fail", "test-rebuild-kill", "test-totals-kill", "test-rebuilds-together", "test-hold-slow-save", "test-spans-cost", "test-fo-refresh-cost"];
const PREFIX = "inventorydb_test_";
const STALE_MS = 6 * 3600_000;

if (!process.env.DATABASE_URL) {
  console.log("run-db-tests: skipped (no DATABASE_URL)");
  process.exit(0);
}
const devUrl = process.env.DATABASE_URL;
const scratch = `${PREFIX}${Date.now()}_${process.pid}`;
const scratchUrl = (() => {
  const u = new URL(devUrl);
  u.pathname = `/${scratch}`;
  return u.toString();
})();

/** One statement on the server's dev database connection (used only for create/drop database). */
async function admin(sql: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: devUrl });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end().catch(() => {});
  }
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function dropStale() {
  const { rows } = await admin(`select datname from pg_database where datname like '${PREFIX}%'`);
  for (const { datname } of rows as { datname: string }[]) {
    const started = Number(/^inventorydb_test_(\d+)_/.exec(datname)?.[1]);
    if (!Number.isFinite(started) || Date.now() - started < STALE_MS) continue;
    await admin(`drop database if exists ${quote(datname)} with (force)`);
    console.log(`run-db-tests: dropped leftover scratch database ${datname}`);
  }
}

let created = false;
let dropping: Promise<void> | null = null;
function dropScratch(): Promise<void> {
  dropping ??= (async () => {
    if (!created) return;
    try {
      await admin(`drop database if exists ${quote(scratch)} with (force)`);
      console.log(`run-db-tests: dropped scratch database ${scratch}`);
    } catch (err) {
      console.error(`run-db-tests: could not drop scratch database ${scratch}: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  })();
  return dropping;
}

let child: ReturnType<typeof spawn> | null = null;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    child?.kill(sig);
    void dropScratch().finally(() => process.exit(130));
  });
}

/** Slow moments printed by each test, in run order (tests that printed none are absent). */
const slowMoments = new Map<string, ParsedSlowMoment[]>();
const ran: string[] = [];

/** Runs one script under tsx with DATABASE_URL set to the scratch database; resolves with its exit code. */
function run(name: string): Promise<number> {
  const file = fileURLToPath(new URL(`./${name}.${name === "test-qc-send" ? "cjs" : "mts"}`, import.meta.url));
  ran.push(name);
  return new Promise((resolve) => {
    child = spawn(process.execPath, ["--import", "tsx", file, ...(name === "test-qc-send" ? ["--scratch"] : [])], {
      stdio: ["inherit", "pipe", "inherit"],
      env: { ...process.env, DATABASE_URL: scratchUrl },
    });
    let pending = "";
    const collect = (line: string) => {
      const m = parseSlowMoment(line);
      if (!m) return;
      const list = slowMoments.get(name) ?? [];
      list.push(m);
      slowMoments.set(name, list);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(collect);
    });
    child.on("exit", (code, signal) => {
      child = null;
      if (pending) collect(pending);
      resolve(code ?? (signal ? 1 : 0));
    });
    child.on("error", (err) => {
      console.error(`run-db-tests: could not start ${name}: ${err.message}`);
      resolve(1);
    });
  });
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((t) => !TESTS.includes(t));
if (unknown.length) {
  console.error(`run-db-tests: unknown test name(s): ${unknown.join(", ")} (known: ${TESTS.join(", ")})`);
  process.exit(2);
}

// The tests that time saves against SAVE_LIMITS (save-waits.ts). When any of them runs, the limits in use go at
// the top of the log, marked where an env override changed them, so a passing run with loosened limits never
// looks like one at the defaults. Importing save-waits.ts here also stops the run on a bad limit value before a
// scratch database is made.
const SAVE_LIMIT_TESTS = ["test-rebuild-saves", "test-rebuild-fail", "test-rebuild-final-fail", "test-rebuild-kill", "test-totals-kill"];
if (SAVE_LIMIT_TESTS.some((t) => !wanted.length || wanted.includes(t))) {
  const { describeSaveLimits } = await import("./save-waits");
  console.log(`run-db-tests: ${describeSaveLimits()}`);
}

try {
  await dropStale();
  await admin(`create database ${quote(scratch)}`);
  created = true;
  console.log(`run-db-tests: created scratch database ${scratch}`);
  for (const name of ["apply-schema", ...(wanted.length ? TESTS.filter((t) => wanted.includes(t)) : TESTS)]) {
    const code = await run(name);
    if (code !== 0) {
      console.error(`run-db-tests: ${name} failed (exit ${code})`);
      process.exitCode = code;
      break;
    }
  }
} catch (err) {
  console.error(`run-db-tests: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  printSlowMomentSummary();
  await dropScratch();
}

/** The end-of-run summary of the slow moments the tests printed (also after a failure). */
function printSlowMomentSummary() {
  const all = [...slowMoments.values()].flat();
  if (!all.length) {
    console.log(`run-db-tests: slow moments: none (${ran.length} script(s) run)`);
    return;
  }
  console.log(`run-db-tests: slow moments (saves over the usual bound; one per scenario tolerated): ${all.length} in total`);
  for (const [name, list] of slowMoments) {
    const scenarios = new Set(list.map((m) => m.scenario));
    const worst = list.reduce((w, m) => (m.saveMs > w.saveMs ? m : w));
    console.log(
      `  ${name}: ${list.length} slow moment(s) in ${scenarios.size} scenario(s); longest save ${worst.saveMs} ms (${worst.scenario})`,
    );
  }
  const holds = [...slowMoments].flatMap(([name, list]) =>
    list.flatMap((m) => m.holds.filter((h) => h.holdsSaves).map((h) => ({ ...h, name, scenario: m.scenario }))),
  );
  const longest = holds.reduce<(typeof holds)[number] | null>((w, h) => (!w || h.ms > w.ms ? h : w), null);
  console.log(
    longest
      ? `  longest hold behind a slow moment: ${longest.rebuild} held saves ${longest.ms} ms (${longest.name}: ${longest.scenario})`
      : "  longest hold behind a slow moment: none seen (no rebuild held saves during them)",
  );
}
