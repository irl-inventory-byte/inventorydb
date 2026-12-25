/**
 * Kept-table refresh (CachedBackend): a table whose change counter hasn't moved is not downloaded again;
 * one whose counter moved is; a backend without counters downloads every time, as before.
 * Run: npx tsx scripts/test-cache-marks.mts
 */
import assert from "node:assert/strict";
import { CachedBackend } from "../src/lib/store/cached";
import type { TableBackend } from "../src/lib/store/backend";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function fake(withMarks: boolean) {
  let reads = 0;
  let mark = 1;
  let rows = [{ hub_id: "a" }];
  const inner = {
    ensureTabs: async () => {},
    readAll: async () => (reads++, rows.map((r) => ({ ...r }))),
    append: async () => {},
    upsert: async () => {},
    ...(withMarks && { changeMarks: async () => new Map([["hubs", String(mark)]]) }),
  } as unknown as TableBackend;
  return { inner, get reads() { return reads; }, change(r: { hub_id: string }[]) { rows = r; mark++; } };
}
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

for (const withMarks of [true, false]) {
  shift = 0;
  const f = fake(withMarks);
  const c = new CachedBackend(f.inner);
  await c.readAll("hubs");
  assert.equal(f.reads, 1);
  shift += 20_000; // older than 15 s: background check
  await c.readAll("hubs");
  await sleep(20);
  assert.equal(f.reads, withMarks ? 1 : 2, "unchanged table not downloaded again when counters exist");
  f.change([{ hub_id: "b" }]);
  shift += 20_000;
  await c.readAll("hubs");
  await sleep(20);
  assert.equal(f.reads, withMarks ? 2 : 3, "changed table downloaded");
  assert.equal((await c.readAll("hubs"))[0].hub_id, "b");
  if (withMarks) {
    shift += 6 * 60_000; // over 5 min since the last download: downloaded in full anyway
    await c.readAll("hubs");
    await sleep(20);
    assert.equal(f.reads, 3, "full read at least every 5 min");
  }
}
// A five-minute refresh burst must leave the other pool slots for live reads.
{
  let running = 0, peak = 0, finished = 0;
  const backend = fake(false).inner;
  const c = new CachedBackend(backend);
  const tabs = ["users", "people", "hubs", "items", "settings"] as const;
  await Promise.all(tabs.map(t => c.readAll(t)));
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  backend.readAll = async (tab) => {
    if (tab === "qc_checks") return [{ id: "live" }];
    peak = Math.max(peak, ++running);
    await paused;
    running--;
    finished++;
    return [];
  };
  shift += 6 * 60_000;
  await Promise.all([...tabs, ...tabs].map(t => c.readAll(t)));
  assert.equal(running, 2);
  assert.equal((await c.readAll("qc_checks"))[0].id, "live");
  release();
  await sleep(10);
  assert.equal(peak, 2);
  assert.equal(finished, tabs.length);
}
Date.now = realNow;
console.log("cache marks: ok");
