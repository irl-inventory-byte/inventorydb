// node --import tsx --test scripts/test-bulk-booking-action.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { KIT_PER_RIG } = require('../src/lib/qc-tracker');

test('bulk save keeps each FO’s kit when only the middle booking is rejected', async () => {
  const rows = [
    { fo: 'alpha', hub: 'blr', rigs: 1, kit: [7, 0, 3, 4, 5, 6] },
    { fo: 'bravo', hub: '', rigs: 2, kit: [11, 12, 13, 14, 15, 16] },
    { fo: 'charlie', hub: 'blr', rigs: 3, kit: [21, 22, 23, 24, 25, 0] },
  ];
  const data = {
    people: rows.map(({ fo }) => ({ person_id: fo, name: fo, role: 'fo' })),
    hubs: [{ hub_id: 'blr' }],
    qc_tracker: [],
  };
  const store = {
    list: async key => data[key],
    async appendRows(key, bookings) {
      assert.equal(key, 'qc_tracker');
      data.qc_tracker.push(...bookings);
    },
  };
  const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
  stub('../src/lib/store', { getStore: () => store });
  stub('../src/lib/authz', { requireRole: async () => ({ name: 'Ops', email: 'ops@example.test' }) });
  stub('../src/app/handover/actions', {});
  stub('../src/lib/receipt-archive', {});
  stub('next/cache', { revalidatePath() {} });
  stub('next/navigation', { redirect(path) { throw new URL(path, 'https://example.test'); } });
  const { createBulkBookings } = require('../src/app/qc-tracker/actions');

  const fd = new FormData();
  fd.set('rows', String(rows.length));
  rows.forEach(({ fo, hub, rigs, kit }, i) => {
    fd.set(`fo_${i}`, fo);
    fd.set(`hub_${i}`, hub);
    fd.set(`rigs_${i}`, String(rigs));
    fd.set(`report_at_${i}`, '2099-01-01T10:00');
    KIT_PER_RIG.forEach(({ key }, j) => fd.set(`kit_${key}_${i}`, String(kit[j])));
  });

  assert.deepEqual(await createBulkBookings(fd), {
    message: 'Created 2 of 3 bookings. Correct the remaining rows and submit again.',
    failed: [{ index: 1, reason: 'Choose the location.' }],
  });
  assert.deepEqual(data.qc_tracker.map(({ fo_id, rigs, kit }) => ({ fo_id, rigs, kit })), [
    { fo_id: 'alpha', rigs: '1', kit: '7;0;3;4;5;6' },
    { fo_id: 'charlie', rigs: '3', kit: '21;22;23;24;25;0' },
  ]);
});
