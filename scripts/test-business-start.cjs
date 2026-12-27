// node --import tsx --test scripts/test-business-start.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

test('optional business start submits only when blank or complete', async t => {
  const { window } = new JSDOM('<form></form>');
  const { document } = window;
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  require.extensions['.css'] = m => { m.exports = {}; };
  require.cache[require.resolve('../src/app/handover/send/ticket-time')] = { exports: {} };
  const { act, createElement: h } = require('react');
  const { createRoot } = require('react-dom/client');
  const { BookingNow } = require('../src/app/qc-tracker/BookingClock');
  const Field = require('../src/app/qc-tracker/DateTimeField').default;
  const form = document.querySelector('form');
  const root = createRoot(form);
  t.after(() => {
    act(() => root.unmount());
    window.close();
  });
  await act(async () => root.render(h(BookingNow.Provider, { value: Date.UTC(2026, 0, 1) },
    h(Field, { name: 'business_at', label: 'Business start time (HH:mm)', initial: '' }))));

  const submissions = [];
  form.onsubmit = event => {
    event.preventDefault();
    submissions.push(new window.FormData(form).get('business_at'));
  };
  const date = form.querySelector('[type=date]');
  const time = form.querySelector('[type=text]');
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const enter = (input, value) => act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

  form.requestSubmit();
  assert.deepEqual(submissions, ['']);
  enter(time, '0930');
  assert.match(form.querySelector('[role=alert]').textContent, /choose a date/i);
  assert.equal(date.validity.valueMissing, true);
  form.requestSubmit();
  assert.deepEqual(submissions, ['']);
  enter(date, '2026-01-02');
  assert.equal(form.querySelector('[role=alert]'), null);
  form.requestSubmit();
  assert.deepEqual(submissions, ['', '2026-01-02T09:30']);
  enter(date, '');
  assert.equal(form.checkValidity(), false);
  enter(time, '');
  assert.equal(form.querySelector('[role=alert]'), null);
  form.requestSubmit();
  assert.deepEqual(submissions, ['', '2026-01-02T09:30', '']);
});
