// Load-test helper (see scripts/LOAD-TEST.md): forces the receipts and field usage rebuilds to run at once
// against DATABASE_URL (a scratch database, never the real one), the way two server processes would after a
// fresh copy, and logs every step that holds saves, one JSON line per step, to the file given as the first
// argument: {t, kind, step, ms} with kind "receipts" or "fo" and step "piece", "groups", "start", "swap" or
// "spans" (the whole spans fill, which holds only its own items' locks), plus a "done" line per rebuild. Steps carry
// the rebuild's progress before the step (batches or events done, and the total), and pieces their `work`: the ms
// spent holding saves (the rest of `ms` is waiting for the saves in flight and for the lock).
// Run load-test-saves.mts alongside to time the saves meanwhile.
import { appendFileSync } from "node:fs";
import { createPool } from "../src/lib/store/postgres";
import { ReceiptHeads } from "../src/lib/store/receipt-heads";
import { FoCheckouts } from "../src/lib/store/fo-checkouts";

const [out] = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? "";
if (!out || !/\/lt[^/]*$/.test(url)) {
  console.error("usage: DATABASE_URL=…/lt15m tsx scripts/load-test-rebuilds.mts <out.jsonl>");
  process.exit(1);
}
const log = (r: Record<string, unknown>) => appendFileSync(out, `${JSON.stringify({ t: new Date().toISOString(), ...r })}\n`);

/** Wraps a private method of a class so each call is timed and logged. */
function time(cls: { prototype: object }, method: string, kind: string, step: string) {
  const proto = cls.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const orig = proto[method];
  proto[method] = async function (this: unknown, ...args: unknown[]) {
    const started = performance.now();
    let work: number | undefined;
    try {
      const out = await orig.apply(this, args);
      // Rebuild pieces return how long their work took once saves were held (the rest of `ms` is lock waits).
      if (typeof out === "number") work = Math.round(out);
      return out;
    } finally {
      const progress = (this as { progress?: { done: number; total: number } | null }).progress;
      log({ kind, step, ms: Math.round(performance.now() - started), work, done: progress?.done, total: progress?.total });
    }
  };
}
time(ReceiptHeads, "rebuildPiece", "receipts", "piece");
time(ReceiptHeads, "recountGroups", "receipts", "groups");
time(FoCheckouts, "rebuildPiece", "fo", "piece");
time(FoCheckouts, "startNext", "fo", "start");
time(FoCheckouts, "swapIn", "fo", "swap");
time(FoCheckouts, "buildSpans", "fo", "spans");

const pool = createPool(url);
const run = async (kind: string, rebuild: () => Promise<void>) => {
  const started = performance.now();
  await rebuild();
  log({ kind, step: "done", ms: Math.round(performance.now() - started) });
};
await Promise.all([
  run("receipts", () => new ReceiptHeads(pool).rebuild({ force: true })),
  run("fo", () => new FoCheckouts(pool).rebuild({ force: true })),
]);
await pool.end();
