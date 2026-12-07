// Number settings read from the environment (SMTP_PORT, EDIT_MAX_DAYS) refuse typos with a clear message
// naming the variable, instead of quietly becoming NaN.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readEnvNumber } from "../src/lib/env-number";

const port = (raw: string | undefined) =>
  readEnvNumber("SMTP_PORT", raw, 465, { min: 1, max: 65535, whole: true, what: "email port" });

// Unset or blank: the default. Plain numbers (with stray spaces) are taken as they are.
assert.equal(port(undefined), 465);
assert.equal(port(""), 465);
assert.equal(port(" 587 "), 587);
assert.equal(readEnvNumber("EDIT_MAX_DAYS", "1.5", 60, { min: 1 }), 1.5);

// Typos, out-of-range values, infinities and fractional ports are refused with the variable and value named.
for (const raw of ["58 7", "abc", "0", "-465", "65536", "465.5", "Infinity", "4,65"]) {
  assert.throws(
    () => port(raw),
    (err: Error) => err.message.startsWith(`SMTP_PORT=${JSON.stringify(raw)} is not a valid email port`),
    `SMTP_PORT=${raw} must be refused`,
  );
}
for (const raw of ["sixty", "0.5", "-3", "NaN"]) {
  assert.throws(
    () => readEnvNumber("EDIT_MAX_DAYS", raw, 60, { min: 1, what: "number of days" }),
    (err: Error) => err.message.startsWith(`EDIT_MAX_DAYS=${JSON.stringify(raw)} is not a valid number of days`),
    `EDIT_MAX_DAYS=${raw} must be refused`,
  );
}
console.log("ok   env numbers: defaults and plain numbers read, typos refused");

// The load test stops at start on a bad EDIT_MAX_DAYS, before connecting or saving anything.
const script = fileURLToPath(new URL("./load-test-saves.mts", import.meta.url));
const run = spawnSync(process.execPath, ["--import", "tsx", script, "/tmp/never-written.jsonl", "/tmp/never-stop"], {
  env: { ...process.env, DATABASE_URL: "postgres://nobody@127.0.0.1:1/lt-env-check", EDIT_MAX_DAYS: "6O" },
  encoding: "utf8",
  timeout: 30_000,
});
assert.equal(run.status, 1, `load test should exit 1 on a bad EDIT_MAX_DAYS:\n${run.stdout}\n${run.stderr}`);
assert.match(run.stderr, /EDIT_MAX_DAYS="6O" is not a valid number of days/);
console.log("ok   env numbers: load test stops at start on a bad EDIT_MAX_DAYS");

// Nothing in scripts/ or src/ reads a number setting with Number(), parseInt(), parseFloat() or a unary plus,
// which would turn a typo into NaN. The planted examples are built from pieces so this file passes its own scan.
{
  const { findLooseEnvNumbers, scanForLooseEnvNumbers } = await import("./env-number-scan");
  const env = "process" + ".env";
  const planted = [
    `const a = 1;`,
    `const port = Number(${env}.SMTP_PORT || 465);`,
    `const days = parseInt(${env}.EDIT_MAX_DAYS ?? "60", 10);`,
    `const ratio = Number.parseFloat(\n  ${env}.RATIO);`,
    `const ms = +${env}.WAIT_MS;`,
    `const n = cond ? +(${env}.N ?? 1) : 2;`,
    `const wrapped = Number((${env}.W));`,
    `const label = "port " + ${env}.SMTP_PORT;`,
    `// Number(${env}.IN_A_COMMENT) is fine`,
    `const ok = readEnvNumber("X", ${env}.X, 1);`,
  ].join("\n");
  const found = findLooseEnvNumbers("planted.ts", planted);
  assert.deepEqual(found.map((f) => f.line), [2, 3, 4, 6, 7, 8], JSON.stringify(found, null, 2));
  assert.ok(found.every((f) => f.file === "planted.ts"));
  assert.match(found[0].text, /SMTP_PORT/);

  const root = fileURLToPath(new URL("..", import.meta.url));
  const loose = scanForLooseEnvNumbers(root, ["scripts", "src"]);
  assert.deepEqual(
    loose,
    [],
    "number settings must go through readEnvNumber (src/lib/env-number.ts) or readLimit (scripts/save-waits.ts):\n" +
      loose.map((l) => `  ${l.file}:${l.line}  ${l.text}`).join("\n"),
  );
  console.log("ok   env numbers: no Number()/parseInt()/parseFloat()/unary plus on process.env in scripts/ or src/");
}
