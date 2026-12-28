// node --import tsx --test scripts/test-download-excel.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');
const { window } = new JSDOM('<main></main>');
const { document } = window;
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement } = require('react');
const { createRoot } = require('react-dom/client');
const DownloadExcel = require('../src/app/item-status/DownloadExcel').default;

test('a failed comparison export unlocks the button and retries the same filtered dates', async t => {
  const href = '/api/inventory-status/daily?' + new URLSearchParams({
    day: '2026-12-22', compare: '2026-12-15', city: 'New Delhi', type: 'rig',
    status: 'Available', id: 'R+42', change: 'status',
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', url => new Promise(resolve => requests.push({ url, resolve })));
  // Keep the delayed object URL cleanup from holding the test process open.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(URL, 'createObjectURL', () => 'blob:comparison');
  const downloads = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function () {
    downloads.push({ href: this.href, name: this.download });
  });

  const root = createRoot(document.querySelector('main'));
  t.after(() => { act(() => root.unmount()); window.close(); });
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
  }

  startDownload(1);
  await act(async () => {
    requests[0].resolve(new Response('Could not prepare the snapshot download.', { status: 503 }));
  });
  assert.match(alert().textContent, /The file couldn't be made \(error 503\). Try again\./);
  assert.equal(alert().querySelector('a[download]').getAttribute('href'), href);
  assert.deepEqual(downloads, []);

  startDownload(2);
  const name = 'Inventory-changes-2026-12-15-to-2026-12-22-retry.xlsx';
  await act(async () => {
    requests[1].resolve(new Response(new Uint8Array([80, 75]), { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${name}"`,
    } }));
  });
  assert.deepEqual(downloads, [{ href: 'blob:comparison', name }]);
  assert.equal(button().disabled, false);
  assert.equal(alert(), null);
  assert.match(document.body.textContent, /Downloaded\. Check your Downloads folder\./);
});
