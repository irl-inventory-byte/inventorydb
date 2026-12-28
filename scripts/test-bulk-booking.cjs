// node --import tsx --test scripts/test-bulk-booking.cjs
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { window } = new JSDOM('<main></main>');
const { document } = window;
window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
require.extensions['.css'] = m => { m.exports = { bulkRow: 'bulkRow' }; };
require.cache[require.resolve('../src/app/handover/send/ticket-time')] = { exports: {} };
const { act, createElement: h } = require('react');
const { createRoot } = require('react-dom/client');
const { BookingNow } = require('../src/app/qc-tracker/BookingClock');
const BulkBooking = require('../src/app/qc-tracker/BulkBooking').default;

test('removing the middle booking and adding another keeps reporting times and kit counts with their FOs', t => {
  const kit = [
    { key: 'battery', name: 'Batteries', perRig: 2 },
    { key: 'cable', name: 'Cables', perRig: 3 },
  ];
  const first = { id: 'a', label: 'Alpha', date: '2027-01-01', time: '08:15' };
  const middle = { id: 'b', label: 'Bravo', date: '2027-01-02', time: '12:30' };
  const last = { id: 'c', label: 'Charlie', date: '2027-01-03', time: '17:45' };
  const added = { id: 'd', label: 'Delta', date: '2027-01-04', time: '21:05' };
  const fos = [first, middle, last, added].map(({ id, label }) => ({ id, label }));
  const root = createRoot(document.querySelector('main'));
  t.after(() => { act(() => root.unmount()); });
  act(() => root.render(h(BookingNow.Provider, { value: Date.parse('2026-12-31T00:00Z') },
    h(BulkBooking, { fos, hubs: [{ id: 'h', name: 'Hub' }], kit, action: async () => assert.fail('unexpected submit') }))));
  const form = document.querySelector('form');
  const rows = () => form.querySelectorAll('.bulkRow');

  function fill(i, booking) {
    const row = rows()[i];
    const hub = row.querySelector(`[name="hub_${i}"]`);
    act(() => {
      hub.value = 'h';
      hub.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    const picker = row.querySelector('[role=combobox]');
    enter(picker, booking.label);
    act(() => {
      picker.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    enter(row.querySelector('[type=date]'), booking.date);
    enter(row.querySelector('[placeholder="HH:mm"]'), booking.time.replace(':', ''));
  }
  function check(...expected) {
    const data = new window.FormData(form);
    assert.equal(data.get('rows'), String(expected.length));
    assert.equal(rows().length, expected.length);
    const submitted = [...data].filter(([name]) => /^(fo_|report_at_)/.test(name));
    assert.deepEqual(submitted, expected.flatMap(({ id, date, time }, i) => [
      [`fo_${i}`, id], [`report_at_${i}`, date ? `${date}T${time}` : ''],
    ]));
    rows().forEach((row, i) => {
      const { label, date, time } = expected[i];
      assert.equal(row.querySelector('[role=combobox]').value, label);
      assert.equal(row.querySelector('[type=date]').value, date);
      assert.equal(row.querySelector('[placeholder="HH:mm"]').value, time);
      assert.ok(row.querySelector(`input[type=hidden][name=fo_${i}]`));
      assert.ok(row.querySelector(`input[type=hidden][name=report_at_${i}]`));
    });
  }

  function changeRigs(i, count) {
    enter(rows()[i].querySelector(`[name="rigs_${i}"]`), String(count));
  }
  function checkKit(...counts) {
    const submitted = [...new window.FormData(form)].filter(([name]) => /^(rigs_|kit_)/.test(name));
    assert.deepEqual(submitted, counts.flatMap(([rigs, batteries, cables], i) => [
      [`rigs_${i}`, String(rigs)],
      [`kit_battery_${i}`, String(batteries)],
      [`kit_cable_${i}`, String(cables)],
    ]));
  }

  fill(0, first);
  fill(1, middle);
  fill(2, last);
  changeRigs(0, 2);
  changeRigs(1, 3);
  changeRigs(2, 4);
  enter(form.querySelector('[name="kit_cable_2"]'), '7');
  check(first, middle, last);
  checkKit([2, 4, 6], [3, 6, 9], [4, 8, 7]);
  act(() => form.querySelector('[aria-label="Remove row 2"]').click());
  check(first, last);
  checkKit([2, 4, 6], [4, 8, 7]);
  changeRigs(1, 5);
  checkKit([2, 4, 6], [5, 10, 7]);
  activateAdd(form, [...form.querySelectorAll('button')].find(b => b.textContent === '+ Add row'));
  check(first, last, { id: '', label: '', date: '', time: '' });
  checkKit([2, 4, 6], [5, 10, 7], [1, 2, 3]);
  fill(2, added);
  // Reusing Charlie's old suffix must not change Charlie's kit.
  changeRigs(2, 6);
  checkKit([2, 4, 6], [5, 10, 7], [6, 12, 18]);
  changeRigs(1, 7);
  checkKit([2, 4, 6], [7, 14, 7], [6, 12, 18]);
  check(first, last, added);

  // Charlie's item-only booking must still submit the manual cables for IM handover.
  changeRigs(1, 0);
  check(first, last, added);
  checkKit([2, 4, 6], [0, 0, 7], [6, 12, 18]);
  const cables = form.querySelector('[name="kit_cable_1"]');
  assert.ok(form.checkValidity());
  assert.ok(cables.matches(':enabled:not([readonly])'));
  enter(cables, '9');
  checkKit([2, 4, 6], [0, 0, 9], [6, 12, 18]);

  changeRigs(1, 7);
  checkKit([2, 4, 6], [7, 14, 9], [6, 12, 18]);
  check(first, last, added);
});

after(() => window.close());
const FoPicker = require('../src/app/qc-tracker/FoPicker').default;
const fos = [{ id: 'a', label: 'Alpha' }];

function enter(input, value) {
  // Use the native setter so React sees the input event as a user edit.
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

function mount(t, element) {
  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  act(() => root.render(element));
  return document.querySelector('form');
}

function activateAdd(form, button) {
  const index = form.querySelectorAll('.bulkRow').length;
  act(() => button.focus());
  assert.ok(document.activeElement === button);
  // jsdom doesn't synthesize the native button click from Enter.
  act(() => {
    const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    if (button.dispatchEvent(enter)) button.click();
  });
  const picker = form.querySelectorAll('.bulkRow')[index].querySelector('[role=combobox]');
  assert.ok(document.activeElement === picker, `expected focus on FO in row ${index + 1}`);
  assert.equal(picker.value, '');
}

test('bulk Add controls focus the first new FO and keep submitted indexes in sync after removal at capacity', t => {
  const choices = [...fos, { id: 'b', label: 'Bravo' }];
  const form = mount(t, h(BookingNow.Provider, { value: Date.parse('2026-12-31T00:00Z') },
    h(BulkBooking, { fos: choices, hubs: [], kit: [], action: async () => assert.fail('unexpected submit') })));
  const [one, batch] = [...form.querySelectorAll('button')].filter(b => b.textContent.startsWith('+ Add'));
  const first = form.querySelector('[role=combobox]');
  assert.ok(!form.contains(document.activeElement));
  enter(first, 'Alpha');
  pick(first);
  enter(form.elements.namedItem('note_0'), 'Keep this note');
  const click = button => act(() => button.click());
  function selectLast(fo) {
    const picker = [...form.querySelectorAll('.bulkRow')].at(-1).querySelector('[role=combobox]');
    enter(picker, fo.label);
    pick(picker);
  }
  function check(count, label, ...lastFos) {
    assert.equal(first.value, 'Alpha');
    assert.equal(form.elements.namedItem('fo_0').value, 'a');
    assert.equal(form.elements.namedItem('note_0').value, 'Keep this note');
    const visible = form.querySelectorAll('.bulkRow').length;
    assert.equal(visible, count);
    const data = new window.FormData(form);
    assert.deepEqual(data.getAll('rows'), [String(visible)]);
    const expected = ['a', ...Array(count - 1 - lastFos.length).fill(''), ...lastFos];
    assert.deepEqual([...data].filter(([name]) => name.startsWith('fo_')),
      expected.map((id, i) => [`fo_${i}`, id]));
    const status = form.querySelector('[role=status]').textContent;
    assert.ok(status.startsWith(`${count} of 50 rows`));
    assert.equal(status.includes('Limit reached'), count === 50);
    assert.equal(one.disabled, count === 50);
    assert.equal(batch.disabled, count === 50);
    assert.equal(batch.textContent, label);
  }
  check(3, '+ Add 5 rows');
  for (let i = 0; i < 9; i++) activateAdd(form, batch);
  check(48, '+ Add last 2 rows');
  activateAdd(form, batch);
  selectLast(choices[0]);
  check(50, '+ Add 5 rows', 'a');
  click(form.querySelector('[aria-label="Remove row 25"]'));
  check(49, '+ Add last 1 row', 'a');
  activateAdd(form, one);
  selectLast(choices[1]);
  check(50, '+ Add 5 rows', 'a', 'b');
});

function pick(input) {
  act(() => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
}

test('one completed bulk booking passes with spare rows, but partial rows block submission', t => {
  const form = mount(t, h(BookingNow.Provider, { value: Date.parse('2026-12-31T00:00Z') },
    h(BulkBooking, { fos, hubs: [{ id: 'h', name: 'Hub' }], kit: [{ key: 'bag', name: 'Bag', perRig: 2 }],
      action: async () => assert.fail('unexpected submit') })));
  const [spare, row] = form.querySelectorAll('.bulkRow');
  const picker = row.querySelector('[role=combobox]');
  enter(picker, 'Alpha');
  pick(picker);
  assert.equal(form.checkValidity(), false);
  enter(row.querySelector('[type=date]'), '2027-01-01');
  enter(row.querySelector('[placeholder="HH:mm"]'), '1215');
  assert.equal(form.checkValidity(), false, 'missing location');
  const hub = row.querySelector('select');
  act(() => {
    hub.value = 'h';
    hub.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.equal(form.checkValidity(), true);
  const data = new window.FormData(form);
  assert.deepEqual([0, 1, 2].map(i => [data.get(`fo_${i}`), data.get(`report_at_${i}`)]),
    [['', ''], ['a', '2027-01-01T12:15'], ['', '']]);
  enter(picker, '');
  assert.equal(form.checkValidity(), false, 'reporting time without FO');
  enter(picker, 'Alpha');
  assert.equal(form.checkValidity(), false, 'exact text is not a selection');
  pick(picker);
  for (const [selector, value, reset = ''] of [
    ['[role=combobox]', 'Al'], ['[placeholder="HH:mm"]', '1200'], ['[type=date]', '2027-01-01'],
    ['[name=note_0]', 'test'], ['[name=rigs_0]', '2', '1'], ['[name=kit_bag_0]', '3', '2'],
  ]) {
    const input = spare.querySelector(selector) || form.querySelector(selector);
    enter(input, value);
    assert.equal(form.checkValidity(), false, selector);
    enter(input, reset);
    assert.equal(form.checkValidity(), true, `cleared ${selector}`);
  }
});

test('single booking requires a selected FO even after clearing', t => {
  const form = mount(t, h('form', null, h(FoPicker, { fos })));
  const picker = form.querySelector('[role=combobox]');
  assert.equal(form.checkValidity(), false);
  enter(picker, 'Alpha');
  assert.equal(form.checkValidity(), false);
  pick(picker);
  assert.equal(form.checkValidity(), true);
  assert.equal(new window.FormData(form).get('fo'), 'a');
  enter(picker, '');
  assert.equal(form.checkValidity(), false);
});

async function submitReviewed(form) {
  await act(async () => form.requestSubmit());
  const modal = form.querySelector('dialog[open]');
  assert.ok(modal);
  await act(async () => modal.querySelector('button:last-child').click());
}

function useWindowFormData(t) {
  const nativeFormData = globalThis.FormData;
  globalThis.FormData = window.FormData;
  t.after(() => { globalThis.FormData = nativeFormData; });
}

test('removing a failed booking keeps errors with their FOs and leaves a fresh row error-free', async t => {
  useWindowFormData(t);
  const choices = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map(label => ({ id: label.toLowerCase(), label }));
  const action = async fd => {
    assert.deepEqual(choices.map((_, i) => fd.get(`fo_${i}`)), choices.map(fo => fo.id));
    return {
      message: 'Created 2 of 5 bookings.',
      failed: [
        { index: 0, reason: 'Unknown FO' },
        { index: 2, reason: 'Booking already open' },
        { index: 4, reason: 'Invalid location' },
      ],
    };
  };
  const form = mount(t, h(BookingNow.Provider, { value: Date.parse('2026-12-31T00:00Z') },
    h(BulkBooking, { fos: choices, hubs: [{ id: 'h', name: 'Hub' }], kit: [], action })));
  const add = [...form.querySelectorAll('button')].find(b => b.textContent === '+ Add row');
  act(() => add.click());
  act(() => add.click());
  form.querySelectorAll('.bulkRow').forEach((row, i) => {
    const picker = row.querySelector('[role=combobox]');
    enter(picker, choices[i].label);
    pick(picker);
    row.querySelector('select').value = 'h';
    enter(row.querySelector('[type=date]'), '2027-01-01');
    enter(row.querySelector('[placeholder="HH:mm"]'), '1200');
  });

  function check(...expected) {
    assert.deepEqual([...form.querySelectorAll('.bulkRow')].map(row => [
      row.querySelector('[role=combobox]').value,
      ...[...row.parentElement.querySelectorAll('[role=alert]')].map(alert => alert.textContent),
    ]), expected);
  }
  const alpha = ['Alpha', 'Not created: Submitted row 1: Unknown FO'];
  const charlie = ['Charlie', 'Not created: Submitted row 3: Booking already open'];
  const echo = ['Echo', 'Not created: Submitted row 5: Invalid location'];
  await submitReviewed(form);
  check(alpha, charlie, echo);
  act(() => form.querySelector('[aria-label="Remove row 2"]').click());
  check(alpha, echo);
  act(() => add.click());
  check(alpha, echo, ['']);
});

function mountBulkSave(t, saveGate) {
  const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
  const { KIT_PER_RIG } = require('../src/lib/qc-tracker');
  const data = {
    people: [{ person_id: 'a', name: 'Alpha', role: 'fo', hub:'h' }],
    hubs: [{ hub_id: 'h', name:'Hub' }],
    qc_tracker: [],
  };
  const store = {
    list: async key => data[key],
    appendRows: async (key, rows) => data[key].push(...rows),
  };
  stub('../src/lib/store', { getStore: () => store });
  stub('../src/lib/authz', { requireRole: async () => ({ name: 'Desk' }) });
  stub('../src/app/handover/actions', {});
  stub('../src/lib/receipt-archive', {});
  stub('next/cache', { revalidatePath() {} });
  let redirect;
  stub('next/navigation', { redirect(path) { redirect = path; throw Error('redirect'); } });
  // Bind the action to this test's store and redirect capture.
  delete require.cache[require.resolve('../src/app/qc-tracker/actions')];
  const { createBulkBookings } = require('../src/app/qc-tracker/actions');
  const submissions = [];
  const action = async fd => {
    assert.equal(fd.get('review:a'), 'Alpha (Hub) — Email missing');
    submissions.push(Object.fromEntries([...fd].filter(([k]) => !k.startsWith('review:'))));
    if (saveGate) await saveGate;
    try {
      return await createBulkBookings(fd);
    } catch (e) {
      if (e.message !== 'redirect') throw e;
      return { message: '', failed: [] }; // navigation ends the real form's lifetime
    }
  };
  useWindowFormData(t);
  const form = mount(t, h(BookingNow.Provider, { value: Date.now() },
    h(BulkBooking, { fos:[{id:'a',label:'Alpha (Hub) — Email missing'}], hubs: [{ id: 'h', name: 'Hub' }], kit: KIT_PER_RIG, action })));
  function fill(i, business) {
    const row = form.querySelectorAll('.bulkRow')[i];
    const picker = row.querySelector('[role=combobox]');
    enter(picker, 'Alpha');
    pick(picker);
    row.querySelector('select').value = 'h';
    enter(row.querySelector('[type=date]'), '2099-03-10');
    enter(row.querySelector('[placeholder="HH:mm"]'), i ? '1545' : '1200');
    enter(row.querySelector(`[name=business_${i}]`), business);
  }
  return { form, fill, data, submissions, get redirect() { return redirect; } };
}

test('an understated row count keeps every booking editable and a corrected retry saves each once', async t => {
  const save = mountBulkSave(t);
  const { form, fill, data, submissions } = save;
  const visits = ['Market', 'Station', 'Park'];
  visits.forEach((business, i) => {
    fill(i, business);
    enter(form.elements[`rigs_${i}`], String(i + 2));
    enter(form.elements[`kit_pb_${i}`], String(i + 7));
    enter(form.elements[`note_${i}`], `door ${i}`);
  });
  const values = () => Object.fromEntries(new window.FormData(form));
  const original = values();
  assert.equal(original.rows, '3');
  form.elements.rows.value = '2';
  await submitReviewed(form);
  assert.deepEqual(submissions, [{ ...original, rows: '2' }]);
  assert.equal(save.redirect, undefined);
  assert.deepEqual(data.qc_tracker, []);
  assert.match(form.querySelector(':scope > [role=alert]').textContent,
    /^No bookings were saved\. The row count is invalid\. Check the rows and submit again\.$/);
  assert.equal(form.querySelectorAll('.bulkRow').length, 3);
  form.elements.rows.value = original.rows;
  assert.deepEqual(values(), original);
  assert.equal(form.hasAttribute('inert'), false);
  visits.forEach((_, i) => {
    const note = form.elements[`note_${i}`];
    assert.equal(note.matches(':disabled, [readonly], [inert] *'), false);
    enter(note, `gate ${i}`);
  });
  const retry = { ...original, note_0: 'gate 0', note_1: 'gate 1', note_2: 'gate 2' };
  await submitReviewed(form);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], retry);
  assert.match(save.redirect, /ok=Created\+3\+of\+3\+bookings/);
  assert.equal(data.qc_tracker.length, visits.length);
  visits.forEach((business, i) => {
    assert.match(data.qc_tracker[i].note, new RegExp(`${business}.*gate ${i}$`));
  });
});

test('slow mixed bulk save ignores repeated submits, keeps the rejected visit after a blank row and retries only its correction', async t => {
  const gate = Promise.withResolvers();
  const save = mountBulkSave(t, gate.promise);
  const { form, fill, data, submissions } = save;
  for (const i of [0, 2]) fill(i, 'Market');
  enter(form.elements.rigs_2, '3');
  enter(form.elements.kit_pb_2, '7');
  enter(form.elements.note_2, 'side door');
  const submit = () => [...form.querySelectorAll('button')].find(b => b.type === 'submit');
  await submitReviewed(form);
  assert.equal(submissions.length, 1);
  assert.equal(submit().textContent, 'Creating…');
  assert.equal(submit().disabled, true);
  assert.ok(form.hasAttribute('inert'));
  // Exercise the submit handler directly, not just the disabled button.
  await act(async () => form.requestSubmit());
  assert.equal(submissions.length, 1, 'second submit while saving');
  await act(async () => gate.resolve());
  assert.equal(submissions.length, 1, 'no queued duplicate after saving');
  assert.equal(form.hasAttribute('inert'), false);
  assert.equal(submit().textContent, 'Create all');
  assert.equal(submit().disabled, false);
  assert.ok(form.elements.business_0.matches(':enabled:not([readonly])'));
  for (const label of ['+ Add row', '+ Add 5 rows']) {
    assert.equal([...form.querySelectorAll('button')].find(b => b.textContent === label).disabled, false);
  }
  assert.equal(save.redirect, undefined);
  assert.equal(data.qc_tracker.length, 1);
  assert.match(form.textContent, /Created 1 of 2 bookings/);
  assert.equal(form.querySelectorAll('.bulkRow').length, 1);
  const row = form.querySelector('.bulkRow');
  assert.match(row.parentElement.querySelector('[role=alert]').textContent, /Submitted row 3: Alpha already has an open booking/);
  assert.equal(row.querySelector('[role=combobox]').value, 'Alpha (Hub) — Email missing');
  const retry = Object.fromEntries(new window.FormData(form));
  assert.equal(retry.rows, '1');
  assert.equal(form.querySelector("[role=status]").textContent, "1 of 50 rows");
  for (const [key, value] of Object.entries(submissions[0])) {
    if (key.endsWith('_2')) assert.equal(retry[key.replace(/_2$/, '_0')], value, key);
  }
  enter(form.elements.business_0, 'Station');
  await submitReviewed(form);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], { ...retry, business_0: 'Station' });
  assert.match(save.redirect, /ok=Created\+1\+of\+1\+booking/);
  assert.equal(data.qc_tracker.length, 2);
  assert.match(data.qc_tracker[1].note, /Station.*side door/);
});

const { BookingOfficer, SingleBooking } = require('../src/app/qc-tracker/BookingReview');
const roster = ['Pune','Kolhapur'].map((city,i) => ({id:String(i),city:city.toLowerCase(),label:`Sam (${city}) — sam${i}@example.test`,email:`sam${i}@example.test`,phone:`12345${i}`}));
const locations = roster.map(f => ({id:f.id,city:f.city,name:f.city}));
test('city change clears old selection and single review can be dismissed without saving', async t => {
  useWindowFormData(t);
  const saved=[];
  const form=mount(t,h(SingleBooking,{fos:roster,action:async fd => saved.push(fd)},h(BookingOfficer,{fos:roster,hubs:locations})));
  const change = city => act(()=>{ form.elements.hub.value=city;form.elements.hub.dispatchEvent(new window.Event('change',{bubbles:true})); });
  change('0');
  const input=form.querySelector('[role=combobox]');
  enter(input,'Sam');
  const options=form.querySelectorAll('[role=option]');
  assert.equal(options.length,1);
  assert.match(options[0].textContent,/Sam \(Pune\)Email: sam0@example.testMobile: 123450/);
  pick(input);
  change('1');
  assert.equal(input.value,'');assert.equal(form.elements.fo.value,'');
  assert(!form.textContent.includes(roster[0].phone));
  enter(input,roster[1].phone);pick(input);
  assert.equal(input.value,'Sam (Kolhapur)');
  assert(form.textContent.includes(`Email: ${roster[1].email}`));
  assert(form.textContent.includes(`Mobile: ${roster[1].phone}`));
  await act(async()=>form.requestSubmit());
  const dialog=()=>document.querySelector('dialog[open]');
  assert(dialog().textContent.includes(roster[1].label));
  assert(dialog().textContent.includes(`Mobile: ${roster[1].phone}`));
  act(()=>dialog().querySelector('button').click());
  assert.equal(saved.length,0);assert.equal(input.value,'Sam (Kolhapur)');
  await act(async()=>form.requestSubmit());
  await act(async()=>dialog().querySelector('button:last-child').click());
  assert.equal(saved.length,1);assert.equal(saved[0].get('review:1'),roster[1].label);
});

test('sheet single and all-ready review show only the submitted FO visits before saving', async t=>{
  useWindowFormData(t);
  const Upload = require('../src/app/qc-tracker/UploadBooking').default;
  const rows=roster.map((fo,i)=>({key:fo.id,line:i+2,business:`Shop ${i}`,hubId:fo.id,city:fo.city,cityKey:fo.city,location:'Area',rigs:1,
    businessLocal:'2099-01-01T11:00',reportLocal:'2099-01-01T08:00',problems:[],foIds:[fo.id],foOptions:[{value:fo.id,label:'Sam'}],icNames:['Ops'],icOptions:[{label:'Ops',value:'Ops'}]}));
  const saves=[];
  mount(t,h(Upload,{fos:roster,hubs:[],kit:[{key:'pb',perRig:2}],tomorrow:'2099-01-01',preview:async()=>({rows}),book:async fd=>{saves.push(fd);return {booked:['0','1'],failed:[],message:'Booked'};}}));
  const input=document.querySelector('input[type=file]');
  Object.defineProperty(input,'files',{value:[new window.File(['test'],'test.csv')]});
  await act(async()=>input.dispatchEvent(new window.Event('change',{bubbles:true})));
  const click = async button=>act(async()=>button.click());
  const dialog=()=>document.querySelector('dialog[open]');
  const rigs=document.querySelector('[aria-label="Rigs for Shop 0, row 2"]');
  for(const value of ['', '-1', '2.5', '21']) {
    enter(rigs,value);
    assert.equal(rigs.getAttribute('aria-invalid'),'true');
    assert(!document.querySelector('[aria-label="Book Shop 0, row 2"]'));
  }
  enter(rigs,'0');
  assert.equal(rigs.getAttribute('aria-invalid'),'false');
  enter(rigs,'3');
  assert.match(rigs.closest('tr').textContent,/Power bank 6/);
  await click(document.querySelector('[aria-label="Book Shop 0, row 2"]'));
  assert.match(dialog().textContent,/Shop 0 · 3 rigs/);
  assert(dialog().textContent.includes(roster[0].email));assert(!dialog().textContent.includes(roster[1].email));
  await click(dialog().querySelector('button'));
  await click([...document.querySelectorAll('button')].find(b=>b.textContent.startsWith('Book all Ready')));
  assert.equal(saves.length,0);
  for(const f of roster) {
    assert(dialog().textContent.includes(f.label));
    assert(dialog().textContent.includes(`Mobile: ${f.phone}`));
  }
  await click(dialog().querySelector('button:last-child'));
  assert.equal(saves.length,1);
  assert.deepEqual(JSON.parse(saves[0].get('rows')).map(r=>r.rigs),[3,1]);
  for(const f of roster)assert.equal(saves[0].get('review:'+f.id),f.label);
});
