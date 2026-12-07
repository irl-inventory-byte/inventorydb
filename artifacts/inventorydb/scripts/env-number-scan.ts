// Finds number settings read straight from the environment with Number(), parseInt(), parseFloat() or a
// unary plus. Those turn a typo into NaN and the setting or check quietly switches off; every number setting
// should go through readEnvNumber (src/lib/env-number.ts) or readLimit (scripts/save-waits.ts) instead.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type LooseRead = { file: string; line: number; text: string };

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ENV = String.raw`\(*\s*process\s*\.\s*env\b`;
const PATTERNS = [
  // Number(process.env.X || 5), Number((process.env.X ?? "5"))
  new RegExp(String.raw`\bNumber\s*\(\s*${ENV}`, "g"),
  // parseInt(process.env.X), Number.parseFloat(process.env.X)
  new RegExp(String.raw`\b(?:Number\s*\.\s*)?parse(?:Int|Float)\s*\(\s*${ENV}`, "g"),
  // +process.env.X where the plus starts an expression (not "a" + process.env.X)
  new RegExp(String.raw`(?:^|[=(,?:\[!&|{};]|\breturn|=>)\s*\+\s*${ENV}`, "gm"),
];

// Blank out comments (keeping line breaks) so a note explaining the rule is not reported.
function stripComments(src: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:\\"'`])\/\/[^\n]*/g, (m, pre: string) => pre + blank(m.slice(pre.length)));
}

/** Loose number reads in one file's text. */
export function findLooseEnvNumbers(file: string, src: string): LooseRead[] {
  const code = stripComments(src);
  const lines = src.split("\n");
  const hits = new Map<number, LooseRead>();
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(code); m; m = re.exec(code)) {
      const at = m.index + (m[0].length - m[0].trimStart().length);
      const line = code.slice(0, at).split("\n").length;
      if (!hits.has(line)) hits.set(line, { file, line, text: lines[line - 1].trim() });
    }
  }
  return [...hits.values()].sort((a, b) => a.line - b.line);
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (SOURCE.test(name)) out.push(path);
  }
}

/** Loose number reads under the given folders (paths reported relative to root). */
export function scanForLooseEnvNumbers(root: string, dirs: string[]): LooseRead[] {
  const files: string[] = [];
  for (const d of dirs) walk(join(root, d), files);
  return files.flatMap((f) => findLooseEnvNumbers(relative(root, f), readFileSync(f, "utf8")));
}
