// node --import tsx scripts/test-qc-bulk-row-numbers.cjs — exercise the action without external writes.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const data = {
  people: [{ person_id: 'fo', name: 'Example', role: 'fo', hub: 'hub' }],
  hubs: [{ hub_id: 'hub', name: 'Pune' }],
  qc_tracker: [],
};
const saved = [];
stub('../src/lib/store', { getStore: () => ({
  list: async key => data[key],
  appendRows: async (key, rows) => {
    assert.equal(key, 'qc_tracker');
    saved.push(...rows);
  },
}) });
stub('../src/lib/authz', { requireRole: async () => ({ name: 'Ops' }) });
stub('../src/app/handover/actions', {});
stub('../src/lib/receipt-archive', {});
stub('next/cache', { revalidatePath() {} });
stub('next/navigation', { redirect: path => { throw new URL(path, 'https://example.test'); } });
const { createBulkBookings } = require('../src/app/qc-tracker/actions');

test.beforeEach(() => { saved.length = 0; });

function oneBooking() {
  const fd = new FormData();
  fd.set('rows', '1');
  fd.set('fo_0', 'fo');
  fd.set('review:fo','Example (Pune) — Email missing');
  fd.set('hub_0', 'hub');
  fd.set('rigs_0', '1');
  fd.set('report_at_0', '2099-01-01T12:00');
  return fd;
}

async function expectInvalidCount(fd) {
  const result = await createBulkBookings(fd);
  assert.match(result.message, /^No bookings were saved\..*row count/);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(saved, []);
}

test('malformed or ambiguous row counts reject the whole batch', async () => {
  for (const count of ['', '0', '-1', '1.5', 'NaN', 'Infinity', '1e0', '1x']) {
    const fd = oneBooking();
    fd.set('rows', count);
    await expectInvalidCount(fd);
  }
  const fd = oneBooking();
  fd.delete('rows');
  await expectInvalidCount(fd);
  fd.append('rows', '1');
  fd.append('rows', '2');
  await expectInvalidCount(fd);
});

test('populated fields beyond the count block even the first valid booking', async () => {
  for (const [name, value] of Object.entries({
    fo_1: 'another', hub_2: 'hub', report_at_3: '2099-01-01T13:00',
    business_4: 'Branch', note_50: 'Details', rigs_1: '0', kit_pb_1: '3',
  })) {
    const fd = oneBooking();
    fd.set(name, value);
    await expectInvalidCount(fd);
  }
});

test('blank spare rows beyond the count do not block a valid booking', async () => {
  const fd = oneBooking();
  fd.set('fo_1', '');
  fd.set('report_at_1', '  ');
  fd.set('rigs_1', '1');
  fd.set('kit_pb_1', '2');
  await assert.rejects(createBulkBookings(fd), url => url.searchParams.get('ok') === 'Created 1 of 1 booking.');
  assert.deepEqual(saved.map(row => row.fo_id), ['fo']);
});

for (const count of [50, 51]) {
  test(`bulk submission with ${count} valid rows saves ${count === 50 ? 'all' : 'none'}`, async () => {
    const fd = new FormData();
    fd.set('rows', String(count));
    const people = Array.from({ length: count }, (_, i) => ({
      person_id: `fo${i}`, name: `Example ${i}`, role: 'fo', hub: 'hub',
    }));
    data.people = [data.people[0], ...people];
    people.forEach(({ person_id }, i) => {
      fd.set(`fo_${i}`, person_id);
      fd.set(`review:${person_id}`, `Example ${i} (Pune) — Email missing`);
      fd.set(`hub_${i}`, 'hub');
      fd.set(`rigs_${i}`, '1');
      fd.set(`report_at_${i}`, '2099-01-01T12:00');
    });
    await assert.rejects(createBulkBookings(fd), url => {
      assert.deepEqual(Object.fromEntries(url.searchParams), count === 50
        ? { view: 'ops', ok: 'Created 50 of 50 bookings.' }
        : { view: 'ops', mode: 'bulk', error: 'No bookings were saved. Submit up to 50 rows at a time.' });
      return true;
    });
    assert.deepEqual(saved.map(row => row.fo_id), count === 50 ? people.map(p => p.person_id) : []);
  });
}

test('partial rows without FO or reporting time are returned for correction, excluding defaults', async () => {
  const fd = oneBooking();
  const changes = { note: 'Details', hub: 'hub', business: 'Branch', rigs: '0', kit_pb: '3', kit_sd: '0' };
  fd.set('rows', '8');
  for (let i = 1; i < 8; i++) {
    fd.set(`fo_${i}`, '');
    fd.set(`report_at_${i}`, ' ');
    fd.set(`note_${i}`, '  ');
    fd.set(`rigs_${i}`, '1');
    fd.set(`kit_pb_${i}`, '2');
    fd.set(`kit_sd_${i}`, '1');
  }
  Object.entries(changes).forEach(([key, value], i) => fd.set(`${key}_${i + 2}`, value));
  const { message, failed } = await createBulkBookings(fd);
  assert.match(message, /^Created 1 of 7 bookings\./);
  assert.deepEqual(failed.map(row => row.index), [2, 3, 4, 5, 6, 7]);
  for (const row of failed) assert.match(row.reason, /Choose the FO/);
  assert.deepEqual(saved.map(row => row.fo_id), ['fo']);
});

test('a cleared quantity alone needs correction, not a fill-at-least-one-row warning', async () => {
  for (const key of ['rigs', 'kit_pb']) {
    const fd = new FormData();
    fd.set('rows', '2');
    fd.set(`${key}_1`, '');
    const { message, failed } = await createBulkBookings(fd);
    assert.match(message, /^Created 0 of 1 booking\./);
    assert.deepEqual(failed.map(row => row.index), [1]);
    assert.deepEqual(saved, []);
  }
});

test('bulk errors use visible rows while totals exclude gaps', async () => {
  const fd = new FormData();
  fd.set('rows', '5');
  fd.set('review:fo','Example (Pune) — Email missing');
  for (let i = 0; i < 5; i++) fd.set(`rigs_${i}`, '1');
  // Rows 2 and 4 are untouched. Row 3 has an invalid hub; row 5 repeats row 1.
  for (const i of [0, 2, 4]) {
    fd.set(`fo_${i}`, 'fo');
    fd.set(`hub_${i}`, i === 2 ? 'removed' : 'hub');
    fd.set(`report_at_${i}`, '2099-01-01T12:00');
  }
  const { message, failed } = await createBulkBookings(fd);
  assert.match(message, /^Created 1 of 3 bookings\./);
  assert.deepEqual(failed, [
    { index: 2, reason: 'Choose the location.' },
    { index: 4, reason: 'Example already has an open booking for this business location and day' },
  ]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].fo_id, 'fo');

  data.qc_tracker = saved;
  const retry = new FormData();
  retry.set('review:fo','Example (Pune) — Email missing');
  retry.set('rows', String(failed.length));
  failed.forEach(({ index }, i) => {
    for (const field of ['fo', 'rigs', 'report_at']) retry.set(`${field}_${i}`, fd.get(`${field}_${index}`));
    retry.set(`hub_${i}`, 'hub');
    retry.set(`business_${i}`, `Branch ${index}`);
  });
  await assert.rejects(createBulkBookings(retry), url => {
    assert.equal(url.searchParams.get('ok'), 'Created 2 of 2 bookings.');
    return true;
  });
  assert.equal(saved.length, 3);
  assert.match(saved[1].note, /Branch 2/);
  assert.match(saved[2].note, /Branch 4/);
});

test('server rejects changed email, unreviewed and wrong-city bookings, including sheet matches',async()=>{
  const {createBooking,bookSheetRows}=require('../src/app/qc-tracker/actions');
  data.qc_tracker=[];data.users=[];
  data.hubs=[{hub_id:'a',name:'Bangalore'},{hub_id:'b',name:'Pune'},{hub_id:'c',name:'North',city:'Bengaluru'}];
  data.people=['a','b'].map(id=>({person_id:id,role:'fo',hub:id,name:'Sam',linked_user:`${id}@example.test`}));
  const fd=new FormData();
  for(const [k,v] of Object.entries({fo:'a',hub:'c',rigs:'1',report_at:'2099-01-01T09:00'}))fd.set(k,v);
  await assert.rejects(createBooking(fd),u=>u.searchParams.get('error').includes('not confirmed'));
  fd.set('review:a','Sam (Bangalore) — old@example.test');
  await assert.rejects(createBooking(fd),u=>u.searchParams.get('error').includes('changed'));
  fd.set('review:a','Sam (Bangalore) — a@example.test');fd.set('hub','b');
  await assert.rejects(createBooking(fd),u=>u.searchParams.get('error').includes('city'));
  assert.equal(saved.length,0);fd.set('hub','c');
  await assert.rejects(createBooking(fd),u=>u.searchParams.has('ok'));
  const row={key:'r1',hubId:'b',business:'Shop',rigs:1,reportLocal:'2099-01-01T09:00',problems:[],foOptions:[],icOptions:[],icNames:[],sheetFo:'Sam',sheetIc:'Ops',foIds:['a']};
  fd.set('rows',JSON.stringify([row]));
  assert.equal((await bookSheetRows(fd)).failed.length,1);
  row.foIds=['b'];fd.set('rows',JSON.stringify([row]));fd.set('review:b','Sam (Pune) — b@example.test');
  for (const rigs of [null, -1, 1.5, 21]) {
    fd.set('rows',JSON.stringify([{...row,rigs}]));
    assert.equal((await bookSheetRows(fd)).failed.length,1);
  }
  fd.set('rows',JSON.stringify([{...row,rigs:3}]));
  assert.deepEqual((await bookSheetRows(fd)).booked,['r1']);
  assert.equal(saved[1].rigs,'3');
  assert.deepEqual(saved.map(p=>p.fo_id),['a','b']);
});
