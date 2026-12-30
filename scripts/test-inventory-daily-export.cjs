// node --import tsx scripts/test-inventory-daily-export.cjs
// Exercise the real download handler with in-memory snapshots. Report timings
// rather than imposing machine-dependent limits; require overlapping HTTP I/O.
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {monitorEventLoopDelay} = require('node:perf_hooks');
const {setTimeout: sleep} = require('node:timers/promises');
const {readXlsx} = require('../src/lib/xlsx-read');

const ids = Array.from({length: 30000}, (_, i) => `IC-${String(i).padStart(6, '0')}`);
const days = ['2026-12-28', '2026-12-29'];
const snapshots = days.map((day, i) => ({
  day, captured_at: new Date(`${day}T12:00:00Z`),
  groups_json: [{item_type:'rig', city:i ? 'Mumbai' : 'Pune', status:i ? 'with_fo' : 'in_stock', ids}],
}));
const pool = {query: async (_, params) => ({rows: params ? snapshots.filter(s => params.includes(s.day)) : snapshots})};
require.cache[require.resolve('../src/lib/store')] = {exports: {
  getSwitching: () => ({state:'postgres', whenReady:async()=>{}, pool}),
}};
require.cache[require.resolve('../src/lib/authz')] = {exports: {
  requireRole: async () => ({role:'im', email:'test@example.test'}),
}};
const {GET} = require('../src/app/api/inventory-status/daily/route');

async function measure(url, compare) {
  const request = new Request(`https://example.test/?day=${days[1]}${compare ? `&compare=${days[0]}` : ''}`);
  const delay = monitorEventLoopDelay({resolution: 5});
  delay.enable();
  await sleep(15);
  const latencies = [];
  let finished = false;
  let overlapping = 0;
  async function probe() {
    do {
      const start = performance.now();
      assert.equal(await (await fetch(url)).text(), 'ok');
      latencies.push(performance.now() - start);
      if (!finished) overlapping++;
      await sleep(5);
    } while (!finished);
  }
  const pending = probe();
  const start = performance.now();
  let response, elapsedMs;
  try {
    response = await GET(request);
  } finally {
    elapsedMs = Math.round(performance.now() - start);
    finished = true;
    await pending;
    delay.disable();
  }
  assert.equal(response.status, 200);
  const file = Buffer.from(await response.arrayBuffer());
  console.log(compare ? 'comparison' : 'daily', {
    elapsedMs, maxLoopMs: Math.round(delay.max / 1e6),
    maxHttpMs: Math.round(Math.max(...latencies)), overlapping,
  });
  const sheets = readXlsx(file);
  assert.deepEqual(sheets.map(s => s.name), compare ? [days.join(' to ')] : ['Summary','Item IDs','Totals']);
  if (!compare) assert.equal(sheets[0].values.at(-1).at(-1), String(ids.length));
  if (!compare) assert.deepEqual(sheets[2].values.slice(1).map(r=>r.slice(2)),[
    ['City','Mumbai','',String(ids.length)],
    ['Asset type','Rigs','',String(ids.length)],
    ['Item status','With FO','with_fo',String(ids.length)],
  ]);
  const rows = sheets[compare ? 0 : 1].values;
  assert.equal(rows.length, ids.length + 1);
  for (const [i, id] of ids.entries()) {
    const row = rows[i+1];
    assert.equal(row[compare ? 0 : 5], id);
    if (compare) {
      assert.equal(row[1], 'City and status changed');
      assert.equal(row[3], 'Pune');
      assert.equal(row[7], 'Mumbai');
    } else assert.equal(row[2], 'Mumbai');
  }
  assert(overlapping > 0, 'No HTTP probe finished during workbook creation');
}

async function main() {
  const server = http.createServer((_, res) => res.end('ok')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    await (await fetch(url)).text();
    for (const compare of [false, true]) await measure(url, compare);
  } finally {
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
