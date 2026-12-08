// Quick check (no database): only src/lib/store/hold-saves.ts may lock the events or items table in a mode that
// makes saves wait (SHARE or stronger). Rebuild pieces hold saves through its holdingSaves(), which first waits
// for the saves already writing (pg_locks, no lock request) and then locks with bounded tries. A rebuild step
// that writes its own "lock table events, items in share mode" queues every new save behind its lock request
// for as long as a slow save already writing runs (a note edit of a big past handover: 5–15 s at 15M events).
//
// Scans the SQL text in string and template literals of every .ts/.tsx file under src/ (comments are not code,
// so they are skipped). A template's ${…} parts are read as their source text, so `lock table ${EVENTS} …` with
// a constant named after the table is caught too. Also checks the checker on a few samples first.
//
// Second check (also no database): every single-key advisory lock taken under src/lib/store
// (pg_advisory_lock, pg_advisory_xact_lock, their try_ and _shared variants) must use a key from REBUILD_LOCKS
// (rebuild-locks.ts) or READ_LOCK (fo-checkouts.ts). The overnight save-wait logs name a hold only by its
// REBUILD_LOCKS key, so a new rebuild locking a bare number would show up there as "(no rebuild key)".
// Two-int keys (per-item / per-batch classes) are a separate key space and are not checked.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { REBUILD_LOCKS } from "../src/lib/store/rebuild-locks";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const ALLOWED = join("src", "lib", "store", "hold-saves.ts");
const GUARDED = new Set(["events", "items"]);
/** Table lock modes that conflict with a save's ROW EXCLUSIVE lock. */
const BLOCKING = new Set(["share", "share row exclusive", "exclusive", "access exclusive"]);

const TABLE = String.raw`(?:"[^"]+"|[\w$.{}"]+)\*?`;
const LOCK = new RegExp(
  String.raw`(^|;|\b)\s*lock\s+(?:table\s+)?(?:only\s+)?(${TABLE}(?:\s*,\s*(?:only\s+)?${TABLE})*)(?:\s+in\s+([a-z ]+?)\s+mode)?`,
  "gi",
);

const tableName = (t: string) =>
  t.replace(/\*$/, "").replace(/^\$\{|\}$/g, "").split(".").pop()!.replace(/"/g, "").toLowerCase();

/** The lock statements in `sql` that make saves wait: `lock … events/items` in SHARE or a stronger mode. */
export function blockingLocks(sql: string): string[] {
  const found: string[] = [];
  for (const m of sql.matchAll(LOCK)) {
    const [whole, lead, tables, mode] = m;
    // Without "in … mode" the lock is ACCESS EXCLUSIVE; then only a statement start counts (not prose like "lock events").
    const atStart = lead === ";" || m.index === 0 || /^\s*$/.test(sql.slice(0, m.index));
    if (mode === undefined && !atStart) continue;
    const modeName = (mode ?? "access exclusive").toLowerCase().replace(/\s+/g, " ");
    if (!BLOCKING.has(modeName)) continue;
    if (tables.split(",").some((t) => GUARDED.has(tableName(t.trim().replace(/^only\s+/i, ""))))) found.push(whole.trim());
  }
  return found;
}

/** SQL-ish text of every string / template literal in a source file, with its line. */
function literals(file: string): { line: number; text: string }[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: { line: number; text: string }[] = [];
  const visit = (node: ts.Node) => {
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) {
      text = node.head.text + node.templateSpans.map((s) => `\${${s.expression.getText(source)}}${s.literal.text}`).join("");
    }
    if (text !== null) {
      out.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text });
      if (ts.isTemplateExpression(node)) node.templateSpans.forEach((s) => visit(s.expression));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "node_modules" ? [] : files(p);
    return /\.tsx?$/.test(d.name) && !d.name.endsWith(".d.ts") ? [p] : [];
  });
}

// The checker itself.
for (const sql of [
  "lock table events, items in share mode",
  "LOCK TABLE public.items IN SHARE ROW EXCLUSIVE MODE",
  'begin; lock table "events" in exclusive mode',
  "lock events",
  "lock table only items",
  "lock table ${OTHER}, events in access exclusive mode",
  "lock table ${EVENTS} in share mode",
]) {
  assert.ok(blockingLocks(sql).length > 0, `the check misses: ${sql}`);
}
for (const sql of [
  "lock table events, items in row exclusive mode",
  "lock table events in row share mode",
  "lock table ${LIVE.checkouts}, ${NEXT.days} in access exclusive mode",
  "select set_config('lock_timeout', $1, true)",
  "select pg_advisory_xact_lock($1)",
  "rows lock events of the same hour, in share mode or not", // prose: no statement start, then a mode of another word
  "select * from events for share",
]) {
  assert.deepEqual(blockingLocks(sql), [], `the check flags: ${sql}`);
}


// ---- Advisory lock keys must be nameable ----

const STORE = join(SRC, "lib", "store");
const ADVISORY_START = /pg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\s*\(/gi;

/**
 * Every advisory lock call in SQL text, with the text between its balanced parentheses (`${…}` parts count
 * as one unit). An unclosed call gets `inner: null`, so the caller fails it rather than skipping it.
 */
export function advisoryCalls(sql: string): { whole: string; inner: string | null }[] {
  const out: { whole: string; inner: string | null }[] = [];
  for (const m of sql.matchAll(ADVISORY_START)) {
    const from = m.index! + m[0].length;
    let depth = 1;
    let i = from;
    for (; i < sql.length && depth > 0; i++) {
      const ch = sql[i];
      if (ch === "(" || ch === "{" || ch === "[") depth++;
      else if (ch === ")" || ch === "}" || ch === "]") depth--;
    }
    out.push(depth === 0 ? { whole: sql.slice(m.index, i), inner: sql.slice(from, i - 1) } : { whole: sql.slice(m.index), inner: null });
  }
  return out;
}

/** Splits a call's argument text on commas outside ${…}, brackets and parentheses. */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** True when `s` is wholly wrapped in one pair of parentheses: "(a)" yes, "(a) + (b)" no. */
function wrapped(s: string): boolean {
  if (!s.startsWith("(") || !s.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0 && i < s.length - 1) return false;
  }
  return true;
}

/** Strips outer parentheses and trailing `::type` casts, which leave the key as it is. */
function bareArg(s: string): string {
  for (;;) {
    const t = s.trim().replace(/\s*::\s*\w+$/, "");
    const u = wrapped(t) ? t.slice(1, -1) : t;
    if (u === s) return u;
    s = u;
  }
}

export type AdvisoryScan = {
  /** "line: call — why" for each single-key lock whose key is not from REBUILD_LOCKS or READ_LOCK. */
  problems: string[];
  /** REBUILD_LOCKS names that a single-key lock call actually takes. */
  keys: Set<string>;
  /** Single-key lock calls seen. */
  count: number;
};

/**
 * The single-key advisory locks in one source file and whether each key comes from REBUILD_LOCKS or
 * READ_LOCK. `fileName` decides only where READ_LOCK may be declared (fo-checkouts.ts). Anything it cannot
 * trace to one of those (a number, an expression, a cast function, SQL kept in a variable) is a problem.
 */
export function scanAdvisoryLocks(fileName: string, code: string): AdvisoryScan {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true);
  const consts = new Map<string, ts.Expression>();
  const imported = new Map<string, string>(); // local name -> module
  const visitDecls = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = node.parent;
      if (ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const) consts.set(node.name.text, node.initializer);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if ((el.propertyName ?? el.name).text === el.name.text) imported.set(el.name.text, node.moduleSpecifier.text);
        }
      }
    }
    ts.forEachChild(node, visitDecls);
  };
  visitDecls(source);

  const fromModule = (name: string, mod: string) => imported.get(name)?.replace(/\.ts$/, "") === mod;
  const isReadLockHome = /(^|[\\/])fo-checkouts\.ts$/.test(fileName);

  /** The REBUILD_LOCKS name (or "READ_LOCK") the key expression comes to, or why it does not. */
  const resolve = (expr: string, depth = 0): { key: string } | { why: string } => {
    expr = bareArg(expr.trim().replace(/\s+as\s+const$/, ""));
    const rebuild = /^REBUILD_LOCKS\.(\w+)$/.exec(expr);
    if (rebuild) {
      if (!fromModule("REBUILD_LOCKS", "./rebuild-locks")) return { why: `${expr}: REBUILD_LOCKS is not imported from ./rebuild-locks` };
      if (!Object.hasOwn(REBUILD_LOCKS, rebuild[1])) return { why: `${expr}: no such key in REBUILD_LOCKS` };
      return { key: rebuild[1] };
    }
    if (expr === "READ_LOCK" && (fromModule("READ_LOCK", "./fo-checkouts") || (isReadLockHome && consts.has("READ_LOCK")))) {
      return { key: "READ_LOCK" };
    }
    if (/^[A-Za-z_$][\w$]*$/.test(expr) && depth < 5) {
      const init = consts.get(expr);
      if (!init) return { why: `${expr}: not a constant of this file set from REBUILD_LOCKS` };
      const r = resolve(init.getText(source), depth + 1);
      return "why" in r ? { why: `${expr} = ${r.why}` } : r;
    }
    return { why: `${expr}: not a REBUILD_LOCKS key` };
  };

  const scan: AdvisoryScan = { problems: [], keys: new Set(), count: 0 };
  const visit = (node: ts.Node): void => {
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) {
      text = node.head.text + node.templateSpans.map((s) => `\${${s.expression.getText(source)}}${s.literal.text}`).join("");
    }
    if (text === null) {
      ts.forEachChild(node, visit);
      return;
    }
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    // The values for $n: the array literal right after the SQL in a call like db.query(sql, [..]).
    const call = node.parent;
    const params =
      ts.isCallExpression(call) && call.arguments[0] === node && call.arguments[1] && ts.isArrayLiteralExpression(call.arguments[1])
        ? call.arguments[1].elements
        : undefined;
    for (const { whole, inner } of advisoryCalls(text)) {
      if (inner === null) {
        scan.problems.push(`${line}: ${whole} — no closing parenthesis, cannot read its key`);
        continue;
      }
      const args = splitArgs(inner);
      if (args.length === 2) continue; // two-int keys: a separate key space
      scan.count++;
      if (args.length !== 1) {
        scan.problems.push(`${line}: ${whole} — ${args.length} arguments, cannot read its key`);
        continue;
      }
      const arg = bareArg(args[0]);
      const param = /^\$(\d+)$/.exec(arg);
      const interp = /^\$\{([\s\S]*)\}$/.exec(arg);
      let r: { key: string } | { why: string };
      if (param) {
        const el = params?.[Number(param[1]) - 1];
        r = el ? resolve(el.getText(source)) : { why: `${arg}: cannot tell its value (pass the SQL and an array of values straight to the call)` };
      } else if (interp) r = resolve(interp[1]);
      else r = { why: `${arg}: not a REBUILD_LOCKS key` };
      if ("why" in r) scan.problems.push(`${line}: ${whole} — ${r.why}`);
      else if (r.key !== "READ_LOCK") scan.keys.add(r.key);
    }
    if (ts.isTemplateExpression(node)) node.templateSpans.forEach((s) => visit(s.expression));
  };
  visit(source);
  return scan;
}

// The checker itself.
const IMPORT = 'import { REBUILD_LOCKS } from "./rebuild-locks";\n';
for (const [name, code] of [
  ["bare number", 'db.query("select pg_advisory_lock(815204999)");'],
  ["number param", 'db.query("select pg_try_advisory_lock($1) as ok", [42]);'],
  ["xact number", "db.query(`select pg_advisory_xact_lock(${7})`);"],
  ["shared number", 'db.query("select pg_advisory_xact_lock_shared($1)", [9]);'],
  ["const of a number", 'const LOCK_KEY = 815_204_776;\ndb.query("select pg_advisory_lock($1)", [LOCK_KEY]);'],
  ["undeclared name", 'db.query("select pg_advisory_lock($1)", [OTHER_KEY]);'],
  ["template const", "const K = 3;\ndb.query(`select pg_advisory_lock(${K})`);"],
  ["unknown REBUILD_LOCKS key", IMPORT + 'db.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.nothing]);'],
  ["inherited property", IMPORT + 'db.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.toString]);'],
  ["REBUILD_LOCKS not imported", 'const REBUILD_LOCKS = { x: 1 };\ndb.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.receipts]);'],
  ["SQL in a variable", IMPORT + 'const sql = "select pg_advisory_lock($1)";\ndb.query(sql, [REBUILD_LOCKS.receipts]);'],
  ["READ_LOCK declared elsewhere", 'const READ_LOCK = 1;\ndb.query("select pg_advisory_lock($1)", [READ_LOCK]);'],
  ["cast bare key", 'db.query("select pg_advisory_lock(5::bigint)");'],
  ["parenthesized number", 'db.query("select pg_advisory_lock((815204999))");'],
  ["parenthesized arithmetic", 'db.query("select pg_advisory_lock((1) + (2))");'],
  ["cast function", 'db.query("select pg_advisory_lock(cast($1 as bigint))", [REBUILD_LOCKS.receipts]);'],
  ["hash of text", "db.query(\"select pg_try_advisory_xact_lock(hashtext('x'))\");"],
  ["nested select", 'db.query("select pg_advisory_lock((select 5))");'],
  ["param plus one", IMPORT + 'db.query("select pg_advisory_lock($1 + 1)", [REBUILD_LOCKS.receipts]);'],
  ["template expression", IMPORT + "db.query(`select pg_advisory_lock(${REBUILD_LOCKS.receipts + 1})`);"],
  ["unclosed", 'db.query("select pg_advisory_lock($1", [5]);'],
] as const) {
  assert.ok(scanAdvisoryLocks("src/lib/store/sample.ts", code).problems.length > 0, `the key check misses: ${name}`);
}
for (const [name, code, file] of [
  ["via const", IMPORT + 'const LOCK_KEY = REBUILD_LOCKS.receipts;\ndb.query("select pg_advisory_lock($1)", [LOCK_KEY]);', "x.ts"],
  ["direct try", IMPORT + 'db.query("select pg_try_advisory_lock($1) as ok", [REBUILD_LOCKS.eventTotals]);', "x.ts"],
  ["template", IMPORT + "db.query(`select pg_advisory_xact_lock(${REBUILD_LOCKS.foCheckouts})`);", "x.ts"],
  ["parenthesized and cast", IMPORT + 'db.query("select pg_advisory_lock(($1)::bigint)", [REBUILD_LOCKS.receipts]);', "x.ts"],
  ["two-int key", 'db.query("select pg_advisory_xact_lock($1, $2)", [815_204_772, s]);', "x.ts"],
  ["two-int template", "db.query(`select pg_advisory_xact_lock(${FO_LOCK_CLASS + 1}, h) from t`);", "x.ts"],
  ["two-int nested", "db.query(`select pg_advisory_xact_lock(${A}, hashtext(lower(x)))`);", "x.ts"],
  ["READ_LOCK at home", 'export const READ_LOCK = 815_204_773;\nc.query("select pg_advisory_xact_lock_shared($1)", [READ_LOCK]);', "src/lib/store/fo-checkouts.ts"],
  ["READ_LOCK imported", 'import { READ_LOCK } from "./fo-checkouts";\nc.query("select pg_advisory_xact_lock($1)", [READ_LOCK]);', "x.ts"],
  ["unlock not checked", 'db.query("select pg_advisory_unlock($1)", [5]);', "x.ts"],
  ["comment", "// select pg_advisory_lock(5)\nconst a = 1;", "x.ts"],
] as const) {
  assert.deepEqual(scanAdvisoryLocks(file, code).problems, [], `the key check flags: ${name}`);
}
// Keys count as used only when a lock call takes them: not a declaration, a comment, or an unlock.
{
  const s = scanAdvisoryLocks(
    "x.ts",
    IMPORT +
      "const LOCK_KEY = REBUILD_LOCKS.receipts; // pg_advisory_lock(REBUILD_LOCKS.itemSummaries)\n" +
      'db.query("select pg_advisory_unlock($1)", [LOCK_KEY]);\n' +
      'db.query("select pg_advisory_unlock($1)", [REBUILD_LOCKS.eventTotals]);\n' +
      'db.query("select pg_advisory_lock($1)", [REBUILD_LOCKS.foCheckouts]);',
  );
  assert.deepEqual([...s.keys], ["foCheckouts"], "the key check counts keys that no lock call takes");
  assert.equal(s.count, 1);
}

const keyProblems: string[] = [];
let lockCount = 0;
const keysUsed = new Set<string>();
for (const file of files(STORE)) {
  const rel = relative(ROOT, file).split(sep).join("/");
  const s = scanAdvisoryLocks(rel, readFileSync(file, "utf8"));
  lockCount += s.count;
  s.keys.forEach((k) => keysUsed.add(k));
  for (const p of s.problems) keyProblems.push(`${rel}:${p}`);
}
assert.ok(lockCount >= Object.keys(REBUILD_LOCKS).length, `found only ${lockCount} single-key advisory locks under src/lib/store: update this check`);
for (const k of Object.keys(REBUILD_LOCKS)) {
  if (!keysUsed.has(k)) keyProblems.push(`REBUILD_LOCKS.${k}: no lock call under src/lib/store takes it (is its rebuild using another key?)`);
}

const problems: string[] = [];
let scanned = 0;
for (const file of files(SRC)) {
  const rel = relative(ROOT, file);
  if (rel === ALLOWED) continue;
  scanned++;
  for (const { line, text } of literals(file)) {
    for (const stmt of blockingLocks(text)) problems.push(`${rel.split(sep).join("/")}:${line}: ${stmt}`);
  }
}
assert.ok(scanned > 20, `scanned only ${scanned} files under src/`);
assert.ok(
  blockingLocks(literals(join(ROOT, ALLOWED)).map((l) => l.text).join("\n")).length > 0,
  "hold-saves.ts no longer takes the lock the check looks for: update this check",
);
if (keyProblems.length) {
  console.error(
    "check-save-holds: these take a single-key advisory lock whose key is not from REBUILD_LOCKS (rebuild-locks.ts)\n" +
      "or READ_LOCK, so the overnight save-wait logs would name their holds \"(no rebuild key)\".\n" +
      "Add the key to REBUILD_LOCKS and lock with it (pass the SQL and an array of values straight to .query):\n  " +
      keyProblems.join("\n  "),
  );
}
if (problems.length) {
  console.error(
    "check-save-holds: these lock events/items so that saves wait, outside src/lib/store/hold-saves.ts.\n" +
      "Hold saves with holdingSaves() instead (it waits for in-flight saves first, then locks with bounded tries):\n  " +
      problems.join("\n  "),
  );
}
if (problems.length || keyProblems.length) process.exit(1);
console.log(`ok   check-save-holds: no code under src/ (${scanned} files) locks events/items against saves outside hold-saves.ts`);
console.log(`ok   check-save-holds: all ${lockCount} single-key advisory locks under src/lib/store use REBUILD_LOCKS or READ_LOCK keys`);
