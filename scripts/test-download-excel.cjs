// node --import tsx --test scripts/test-download-excel.cjs
const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { window } = new JSDOM('<main></main>');
const { document } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement } = require('react');
const { createRoot } = require('react-dom/client');
const DownloadExcel = require('../src/app/item-status/DownloadExcel').default;
const { buildXlsx } = require('../src/lib/xlsx');
after(() => window.close());

test('dashboard downloads the latest or selected daily summary without item filters', async t => {
  const css = require.resolve('../src/app/dashboard/dashboard.module.css');
  require.cache[css] = {loaded:true, exports:{}};
  t.after(() => { delete require.cache[css]; });
  const Summary = require('../src/app/dashboard/InventorySummaryDownload').default;
  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  const render = dates => act(() => root.render(createElement(Summary, {dates})));
  const button = () => document.querySelector('button');
  render(null);
  assert.match(document.querySelector('[role="alert"]').textContent, /Refresh/);
  render([]);
  assert.equal(button(),null);
  const days = ['2026-12-29','2026-12-28'];
  render(days);
  const select = document.querySelector('select');
  assert.equal(select.value, days[0]);
  const saved = [];
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function() { saved.push(this.download); });
  const requests = [];
  t.mock.method(globalThis,'fetch',async href => {
    requests.push(href);
    const day = new URL(href,'https://example.test').searchParams.get('day');
    return new Response(buildXlsx([{name:'Inventory',header:['Day'],rows:[[day]]}]), {headers:{
      'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition':`attachment; filename="Inventory-Daily-Summary-${day}.xlsx"`,
    }});
  });
  for (const day of days) {
    act(() => {
      select.value = day;
      select.dispatchEvent(new window.Event('change',{bubbles:true}));
    });
    assert.doesNotMatch(document.body.textContent,/Downloaded/);
    await act(async () => button().click());
    assert.equal(requests.at(-1),`/api/inventory-status/daily?format=summary&day=${day}`);
    assert.equal(saved.at(-1),`Inventory-Daily-Summary-${day}.xlsx`);
    assert.match(document.body.textContent,/Downloaded/);
  }
  render([days[0]]);
  assert.equal(button(),null);
  assert.doesNotMatch(document.body.textContent,/Downloaded/);
});

test('only missing daily dates prompt a refresh instead of a stale direct link', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Not found', { status: 404 }));
  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  for (const href of [
    '/api/inventory-status/daily?day=2026-12-22',
    '/api/inventory-status/daily?day=2026-12-22&compare=2026-12-15',
    '/api/inventory-status?type=rig',
    '/api/qc-tracker?city=Delhi',
  ]) {
    act(() => root.render(createElement(DownloadExcel, { key: href, href, label: 'Download Excel', style: {} })));
    const button = document.querySelector('button');
    await act(async () => button.click());
    assert.equal(button.disabled, false);
    const alert = document.querySelector('[role="alert"]');
    if (href.startsWith('/api/inventory-status/daily?')) {
      assert.match(alert.textContent, /date is no longer available\. Refresh the page and choose from the available dates\./);
      assert.doesNotMatch(alert.textContent, /try again|retry/i);
      assert.equal(alert.querySelector('a'), null);
    } else {
      assert.match(alert.textContent, /The file couldn't be made \(error 404\). Try again\./);
      assert.equal(alert.querySelector('a[download]').getAttribute('href'), href);
    }
  }
});

test('changing the saved day clears 404 guidance before the next filtered comparison download', async t => {
  const selection = {
    day: '2026-12-22', compare: '2026-12-15', city: 'New Delhi', type: 'rig',
    status: 'in_stock', id: 'R+42', change: 'city', direction: 'destination',
  };
  const newDay = '2026-12-23';
  const snapshots = [selection.compare, selection.day, newDay].map((day, i) => ({
    day, captured_at: new Date(`${day}T00:00:00Z`),
    groups_json: [{ item_type: 'rig', city: i ? 'New Delhi' : 'Pune', status: 'in_stock', ids: ['R+42'] }],
  }));
  const pool = { query: async (_, days) => ({
    rows: days ? snapshots.filter(s => days.includes(s.day)) : snapshots.toReversed(),
  }) };
  function isolate(path, exports) {
    const key = require.resolve(path);
    const original = require.cache[key];
    if (exports === undefined) delete require.cache[key];
    else require.cache[key] = { loaded: true, exports };
    t.after(() => {
      if (original) require.cache[key] = original;
      else delete require.cache[key];
    });
  }
  isolate('../src/lib/store', { getSwitching: () => ({ state: 'postgres', whenReady: async () => {}, pool }) });
  isolate('../src/lib/authz', { requireRole: async () => ({ role: 'im' }) });
  isolate('../src/app/admin/admin.module.css', {});
  isolate('../src/app/item-status/daily/daily.module.css', {});
  isolate('next/link', 'a');
  isolate('../src/lib/inventory-daily');
  isolate('../src/app/item-status/daily/page');
  const DailySummary = require('../src/app/item-status/daily/page').default;
  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  // Reconcile the page itself: a key supplied by the test would mask a missing page key.
  async function render(params) {
    const page = await DailySummary({ searchParams: Promise.resolve(params) });
    act(() => root.render(page));
  }
  const button = () => document.querySelector('button[type="button"]');
  const alert = () => document.querySelector('[role="alert"]');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    requests.push(new URL(href, 'https://example.test'));
    if (requests.length === 1) return new Response('Snapshot not found', { status: 404 });
    return new Response(buildXlsx([{ name: 'Changes', header: ['Item ID'], rows: [['R+42']] }]), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const save = t.mock.method(window.HTMLAnchorElement.prototype, 'click', () => {});
  function checkRequest(url, expected) {
    assert.equal(url.pathname, '/api/inventory-status/daily');
    assert.equal(url.searchParams.size, Object.keys(expected).length);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(url.searchParams.getAll(key), [value], key);
  }

  await render(selection);
  await act(async () => button().click());
  checkRequest(requests[0], selection);
  assert.match(alert().textContent, /date is no longer available\. Refresh the page/);
  assert.equal(save.mock.callCount(), 0);

  const form = document.querySelector('form');
  form.elements.namedItem('day').value = newDay;
  await render(Object.fromEntries(new window.FormData(form)));
  assert.equal(requests.length, 1);
  assert.ok(!alert(), 'The old missing-date alert must disappear before the next click');
  assert.doesNotMatch(document.body.textContent, /no longer available|Refresh the page/);
  assert.equal(button().disabled, false);
  assert.match(button().textContent, /Download Excel/);

  await act(async () => button().click());
  assert.equal(requests.length, 2);
  checkRequest(requests[1], { ...selection, day: newDay });
  assert.equal(save.mock.callCount(), 1);
  assert.match(document.body.textContent, /Downloaded\. Check your Downloads folder/);
  t.mock.timers.tick(60_000);
});

test('only same-date daily comparisons replace 400 retry links with date guidance', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Bad request', { status: 400 }));
  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  for (const [href, sameDate] of [
    ['/api/inventory-status/daily?compare=2026-12-22&city=Delhi&day=2026-12-22', true],
    ['/api/inventory-status/daily?compare=2026-12-22', true],
    ['/api/inventory-status/daily?day=2026-12-22', false],
    ['/api/inventory-status/daily?day=2026-12-22&compare=2026-12-15', false],
    ['/api/inventory-status?day=2026-12-22&compare=2026-12-22', false],
  ]) {
    act(() => root.render(createElement(DownloadExcel, { key: href, href, label: 'Download Excel', style: {} })));
    const button = document.querySelector('button');
    await act(async () => button.click());
    assert.equal(button.disabled, false);
    const alert = document.querySelector('[role="alert"]');
    if (sameDate) {
      assert.match(alert.textContent, /Choose two different saved dates to compare\./);
      assert.doesNotMatch(alert.textContent, /try again|retry/i);
      assert.equal(alert.querySelector('a'), null);
    } else {
      assert.match(alert.textContent, /error 400.*Try again/);
      assert.equal(alert.querySelector('a[download]').getAttribute('href'), href);
    }
  }
});

function setupDownload(t, { day = '2026-12-22', compare = '2026-12-15' } = {}) {
  const href = '/api/inventory-status/daily?' + new URLSearchParams({
    day, compare, city: 'New Delhi', type: 'rig',
    status: 'Available', id: 'R+42', change: 'status',
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, { signal, cache, credentials }) => new Promise((resolve, reject) => {
    requests.push({ url, signal, cache, credentials, resolve });
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let urlCount = 0;
  t.mock.method(URL, 'createObjectURL', () => `blob:comparison-${++urlCount}`);
  const revoked = [];
  t.mock.method(URL, 'revokeObjectURL', url => { revoked.push(url); });
  const downloads = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function () {
    assert.ok(!revoked.includes(this.href), 'download URL must still be live at click');
    downloads.push({ href: this.href, name: this.download });
  });

  const root = createRoot(document.querySelector('main'));
  t.after(() => act(() => root.unmount()));
  act(() => root.render(createElement(DownloadExcel, { href, label: 'Download Excel', style: {} })));
  const button = () => document.querySelector('button');
  const alert = () => document.querySelector('[role="alert"]');
  function startDownload(attempt) {
    assert.equal(button().disabled, false);
    assert.match(button().textContent, /Download Excel/);
    act(() => button().click());
    assert.equal(button().disabled, true);
    assert.match(button().textContent, /Preparing the Excel file/);
    assert.equal(alert(), null);
    assert.equal(requests.length, attempt);
    assert.equal(requests[attempt - 1].url, href);
    assert.equal(requests[attempt - 1].signal.aborted, false);
  }

  async function retrySuccessfully() {
    startDownload(2);
    const name = 'Inventory-changes-2026-12-15-to-2026-12-22-retry.xlsx';
    let stream;
    const response = new Response(new ReadableStream({
      start(controller) { stream = controller; },
    }), { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${name}"`,
    } });
    await act(async () => { requests[1].resolve(response); });
    assert.equal(response.bodyUsed, true);
    const chunks = [[80, 75], [3, 4, 0, 255], [19, 128, 42]];
    for (const bytes of chunks) {
      await act(async () => { stream.enqueue(Uint8Array.from(bytes)); });
      assert.equal(stream.desiredSize, 1); // Consumed, but not yet closed.
      assert.deepEqual(downloads, []);
      assert.equal(URL.createObjectURL.mock.callCount(), 0);
      assert.equal(button().disabled, true);
      assert.match(button().textContent, /Preparing the Excel file/);
      assert.equal(alert(), null);
      assert.doesNotMatch(document.body.textContent, /Downloaded/i);
    }
    await act(async () => { stream.close(); });
    assert.equal(requests.length, 2);
    assert.deepEqual(downloads, [{ href: 'blob:comparison-1', name }]);
    assert.equal(URL.createObjectURL.mock.callCount(), 1);
    const [saved] = URL.createObjectURL.mock.calls[0].arguments;
    assert.ok(saved instanceof Blob);
    assert.deepEqual(new Uint8Array(await saved.arrayBuffer()), Uint8Array.from(chunks.flat()));
    assert.equal(button().disabled, false);
    assert.equal(alert(), null);
    assert.match(document.body.textContent, /Downloaded\. Check your Downloads folder\./);
  }

  async function finishDownload(attempt, name) {
    await act(async () => {
      requests[attempt - 1].resolve(new Response(new Uint8Array([80, 75]), { headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${name}"`,
      } }));
    });
    assert.equal(requests.length, attempt);
    assert.equal(button().disabled, false);
    assert.equal(alert(), null);
    assert.match(document.body.textContent, /Downloaded\. Check your Downloads folder\./);
  }

  startDownload(1);
  return { requests, downloads, button, alert, href, retrySuccessfully, startDownload, finishDownload, revoked };
}

test('a workbook without Content-Disposition downloads once as Item-status.xlsx', async t => {
  const { requests, downloads, button, alert } = setupDownload(t);
  const workbook = buildXlsx([{ name: 'Changes', header: ['Item ID'], rows: [['R+42']] }]);
  await act(async () => {
    requests[0].resolve(new Response(workbook, { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    } }));
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(downloads, [{ href: 'blob:comparison-1', name: 'Item-status.xlsx' }]);
  assert.equal(button().disabled, false);
  assert.equal(alert(), null);
  assert.match(document.body.textContent, /Downloaded\. Check your Downloads folder\./);
});

test('staggered Excel downloads each release their own URL exactly once after 60 seconds', async t => {
  const { downloads, revoked, startDownload, finishDownload } = setupDownload(t);
  const first = { href: 'blob:comparison-1', name: 'first.xlsx' };
  const second = { href: 'blob:comparison-2', name: 'second.xlsx' };
  await finishDownload(1, first.name);
  assert.deepEqual(downloads, [first]);
  assert.deepEqual(revoked, []);

  t.mock.timers.tick(15_000);
  startDownload(2);
  t.mock.timers.tick(5_000); // The second URL's lifetime starts on success, not request.
  await finishDownload(2, second.name);
  assert.deepEqual(downloads, [first, second]);
  assert.equal(URL.createObjectURL.mock.callCount(), 2);
  assert.deepEqual(revoked, []);

  t.mock.timers.tick(39_999);
  assert.deepEqual(revoked, []);
  t.mock.timers.tick(1);
  assert.deepEqual(revoked, [first.href]);
  t.mock.timers.tick(19_999);
  assert.deepEqual(revoked, [first.href]);
  t.mock.timers.tick(1);
  assert.deepEqual(revoked, [first.href, second.href]);
  t.mock.timers.tick(120_000);
  assert.deepEqual(revoked, [first.href, second.href]);
});

test('repeating a successful comparison clears Downloaded before a 404 shows refresh guidance', async t => {
  const { requests, downloads, button, alert, startDownload, finishDownload } = setupDownload(t);
  const first = { href: 'blob:comparison-1', name: 'comparison.xlsx' };
  await finishDownload(1, first.name);
  assert.deepEqual(downloads, [first]);

  startDownload(2);
  assert.doesNotMatch(document.body.textContent, /Downloaded/i);
  assert.deepEqual(downloads, [first]);
  await act(async () => {
    requests[1].resolve(new Response('Snapshot not found', { status: 404 }));
  });
  assert.equal(requests.length, 2);
  assert.match(alert().textContent, /date is no longer available\. Refresh the page and choose from the available dates\./);
  assert.doesNotMatch(document.body.textContent, /Downloaded|try again|retry|direct link/i);
  assert.equal(document.querySelector('a'), null);
  assert.equal(button().disabled, false);
  assert.match(button().textContent, /Download Excel/);
  assert.deepEqual(downloads, [first]);
  assert.equal(URL.createObjectURL.mock.callCount(), 1);
});

test('a failed comparison export unlocks the button and retries the same filtered dates', async t => {
  const { requests, downloads, alert, href, retrySuccessfully } = setupDownload(t);
  await act(async () => {
    requests[0].resolve(new Response('Could not prepare the snapshot download.', { status: 503 }));
  });
  assert.match(alert().textContent, /The file couldn't be made \(error 503\). Try again\./);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);

  await retrySuccessfully();
  for (const { cache, credentials, signal } of requests) {
    assert.equal(cache, 'no-store');
    assert.equal(credentials, 'same-origin');
    assert.ok(signal instanceof AbortSignal);
  }
  assert.notStrictEqual(requests[1].signal, requests[0].signal);
  assert.equal(requests[1].signal.aborted, false);
});

test('a 404 on comparison retry replaces the 503 and direct link with refresh guidance', async t => {
  const { requests, downloads, button, alert, href, startDownload } = setupDownload(t, {
    day: '2026-12-22', compare: '2026-12-15',
  });
  await act(async () => {
    requests[0].resolve(new Response('Could not prepare the snapshot download.', { status: 503 }));
  });
  assert.match(alert().textContent, /The file couldn't be made \(error 503\)\. Try again\./);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);

  startDownload(2);
  await act(async () => {
    requests[1].resolve(new Response('Snapshot not found', { status: 404 }));
  });
  assert.equal(requests.length, 2);
  assert.match(alert().textContent, /date is no longer available\. Refresh the page and choose from the available dates\./);
  assert.doesNotMatch(document.body.textContent, /503|try again|retry|direct link|Downloaded/i);
  assert.equal(document.querySelector('a'), null);
  assert.equal(button().disabled, false);
  assert.match(button().textContent, /Download Excel/);
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);
});

test('a daily 503 before date validation stays retryable even when the dates match', async t => {
  const { requests, downloads, button, alert, href } = setupDownload(t, {
    day: '2026-12-22', compare: '2026-12-22',
  });
  await act(async () => {
    requests[0].resolve(new Response('Could not prepare the snapshot download.', { status: 503 }));
  });
  assert.equal(button().disabled, false);
  assert.match(button().textContent, /Download Excel/);
  assert.match(alert().textContent, /The file couldn't be made \(error 503\). Try again\./);
  assert.doesNotMatch(alert().textContent, /dates are the same|choose two different|date is no longer available/i);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);
});

test('a connection drop after Excel headers but before the first byte retries with the original filters', async t => {
  const { requests, downloads, button, alert, href, retrySuccessfully } = setupDownload(t);
  let stream;
  const response = new Response(new ReadableStream({
    start(controller) { stream = controller; },
  }), { headers: {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="comparison.xlsx"',
  } });

  await act(async () => { requests[0].resolve(response); });
  assert.equal(response.bodyUsed, true);
  assert.equal(button().disabled, true);
  assert.equal(alert(), null);
  assert.doesNotMatch(document.body.textContent, /Downloaded/);

  await act(async () => { stream.error(new TypeError('Connection lost')); });
  assert.match(alert().textContent, /Connection lost/);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.doesNotMatch(document.body.textContent, /Downloaded/);
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);

  await retrySuccessfully();
});

test('a non-redirected 502 gateway page shows only Excel retry guidance and the direct link', async t => {
  const { requests, downloads, button, alert, href } = setupDownload(t);
  const page = new Response('<html><body><h1>Bad Gateway</h1><pre>INTERNAL_UPSTREAM_TIMEOUT_7F42</pre></body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  assert.equal(page.redirected, false);
  await act(async () => { requests[0].resolve(page); });

  assert.equal(button().disabled, false);
  assert.equal(alert().textContent, "The file couldn't be made (error 502). Try again. Or try the direct link");
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.doesNotMatch(document.body.textContent, /INTERNAL_UPSTREAM_TIMEOUT_7F42|Bad Gateway|<[^>]+>|Downloaded/i);
  assert.equal(document.querySelector('h1, pre'), null);
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);
});

for (const [path, message] of [
  ['/login', 'You were signed out. Sign in again and retry.'],
  ['/?denied=1', "Your login doesn't have access to this download."],
]) {
  test(`an Excel redirect to ${path} shows the access error without saving HTML`, async t => {
    const { requests, downloads, button, alert, retrySuccessfully } = setupDownload(t);
    // Fetch has followed the redirect, so the final HTML page has status 200.
    const page = new Response('<html><body>Account</body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    Object.defineProperties(page, {
      redirected: { value: true },
      url: { value: `https://inventory.example${path}` },
    });
    await act(async () => { requests[0].resolve(page); });
    assert.ok(alert().textContent.startsWith(message), alert().textContent);
    assert.deepEqual(downloads, []);
    assert.equal(URL.createObjectURL.mock.callCount(), 0);
    assert.equal(button().disabled, false);

    await retrySuccessfully();
  });
}

test('an empty Excel response with status 200 shows an error and allows a successful retry', async t => {
  const { requests, downloads, alert, href, retrySuccessfully } = setupDownload(t);
  await act(async () => {
    requests[0].resolve(new Response(new Uint8Array(0), { status: 200, headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="empty.xlsx"',
    } }));
  });
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);
  assert.doesNotMatch(document.body.textContent, /Downloaded/i);
  assert.match(alert().textContent, /empty\. Try again\./i);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);

  await retrySuccessfully();
  assert.equal(URL.createObjectURL.mock.callCount(), 1);
  assert.ok(URL.createObjectURL.mock.calls[0].arguments[0].size > 0);
});

test('an interrupted Excel body never saves partial bytes or reports success before retry', async t => {
  const { requests, downloads, button, alert, href, retrySuccessfully } = setupDownload(t);
  let stream;
  const response = new Response(new ReadableStream({
    start(controller) {
      stream = controller;
      controller.enqueue(new Uint8Array([80, 75, 3, 4]));
    },
  }), { status: 200, headers: {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="interrupted.xlsx"',
  } });
  function assertNotSaved() {
    assert.deepEqual(downloads, []);
    assert.equal(URL.createObjectURL.mock.callCount(), 0);
    assert.doesNotMatch(document.body.textContent, /Downloaded/i);
  }

  await act(async () => { requests[0].resolve(response); });
  assert.equal(response.bodyUsed, true);
  assert.equal(stream.desiredSize, 1); // First chunk consumed, body still open.
  assert.equal(button().disabled, true);
  assert.match(button().textContent, /Preparing the Excel file/);
  assert.equal(alert(), null);
  assertNotSaved();

  await act(async () => { stream.error(new TypeError('Connection interrupted')); });
  assert.match(alert().textContent, /Connection interrupted/);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assertNotSaved();

  await retrySuccessfully();
});

test('a retry gets a full two minutes after a 503 just before the original deadline', async t => {
  const { requests, downloads, button, alert, href, startDownload } = setupDownload(t);
  await act(async () => {
    t.mock.timers.tick(119_999);
    requests[0].resolve(new Response('Service unavailable', { status: 503 }));
  });
  assert.match(alert().textContent, /error 503.*Try again/);

  startDownload(2);
  const { signal } = requests[1];
  assert.notStrictEqual(signal, requests[0].signal);
  async function advanceWhileBusy(ms) {
    await act(async () => { t.mock.timers.tick(ms); });
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(signal.aborted, false);
    assert.equal(button().disabled, true);
    assert.match(button().textContent, /Preparing the Excel file/);
    assert.equal(alert(), null);
    assert.deepEqual(downloads, []);
  }
  await advanceWhileBusy(2); // One millisecond past the original deadline.
  await advanceWhileBusy(119_999 - 2); // One millisecond before the retry deadline.

  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.name, 'AbortError');
  assert.equal(requests.length, 2);
  assert.equal(button().disabled, false);
  assert.match(alert().textContent, /The file took too long\. Try again in a minute\./);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);
  assert.doesNotMatch(document.body.textContent, /Downloaded/i);
});

test('a comparison export aborts at two minutes and retries without a stale timeout', async t => {
  const { requests, downloads, button, alert, href, retrySuccessfully } = setupDownload(t);
  const { signal } = requests[0];
  await act(async () => { t.mock.timers.tick(119_999); });
  assert.equal(signal.aborted, false);
  assert.equal(button().disabled, true);
  assert.equal(alert(), null);
  assert.deepEqual(downloads, []);

  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.name, 'AbortError');
  assert.equal(requests.length, 1);
  assert.match(alert().textContent, /The file took too long\. Try again in a minute\./);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);
  assert.equal(URL.createObjectURL.mock.callCount(), 0);

  await retrySuccessfully();
  await act(async () => { t.mock.timers.tick(120_000); });
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(alert(), null);
  assert.equal(downloads.length, 1);
});
