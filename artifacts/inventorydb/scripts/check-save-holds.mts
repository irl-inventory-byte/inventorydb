// Quick check (no database): only src/lib/store/hold-saves.ts may lock the events or items table in a mode that
// makes saves wait (SHARE or stronger). Rebuild pieces hold saves through its holdingSaves(), which first waits
// for the saves already writing (pg_locks, no lock request) and then locks with bounded tries. A rebuild step
// that writes its own "lock table events, items in share mode" queues every new save behind its lock request
// for as long as a slow save already writing runs (a note edit of a big past handover: 5–15 s at 15M events).
//
// Scans the SQL text in string and template literals of every .ts/.tsx file under src/ (comments are not code,
// so they are skipped). A template's ${…} parts are read as their source text, so `lock table ${EVENTS} …` with
// a constant named after the table is caught too. Also checks the checker on a few samples first.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
if (problems.length) {
  console.error(
    "check-save-holds: these lock events/items so that saves wait, outside src/lib/store/hold-saves.ts.\n" +
      "Hold saves with holdingSaves() instead (it waits for in-flight saves first, then locks with bounded tries):\n  " +
      problems.join("\n  "),
  );
  process.exit(1);
}
console.log(`ok   check-save-holds: no code under src/ (${scanned} files) locks events/items against saves outside hold-saves.ts`);
