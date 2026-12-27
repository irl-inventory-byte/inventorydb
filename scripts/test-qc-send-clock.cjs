// node --import tsx --test scripts/test-qc-send-clock.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
require.extensions['.css'] = m => { m.exports = {}; };
const time = { ticketTime: async () => initialNow };
require.cache[require.resolve('../src/app/handover/send/ticket-time')] = { exports: time };
const Actions = require('../src/app/handover/send/QcSendActions').default;
const cutoff = Date.parse('2026-12-26T00:00:00+05:30');
const initialNow = cutoff - 31 * 60_000;

// Run the component's actual effect, timer and click handler without a browser.
// Keep the server, device wall clock and elapsed clock independently controllable.
function mount(t, sample, hours = 6) {
  t.mock.timers.enable({ apis: ['Date'], now: initialNow + hours * 3600_000 });
  const win = global.window = new EventTarget();
  const doc = global.document = new EventTarget();
  t.after(() => { delete global.window; delete global.document; });
  let elapsed = 0, effect, now = initialNow;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(time, 'ticketTime', sample);
  const timers = new Set();
  win.setTimeout = t.mock.fn((run, delay) => {
    const handle = { run, delay };
    timers.add(handle);
    return handle;
  });
  win.clearTimeout = handle => timers.delete(handle);
  function pending() {
    assert.equal(timers.size, 1, 'expected one pending Send timer');
    return [...timers][0];
  }
  function advance(ms) { elapsed += ms; }
  function fireNext() {
    const timer = pending();
    timers.delete(timer);
    advance(timer.delay);
    timer.run();
  }
  const clock = {};
  t.mock.method(React, 'useRef', () => clock);
  t.mock.method(React, 'useState', () => [now, value => { now = value; }]);
  t.mock.method(React, 'useEffect', fn => { effect = fn; });
  const render = () => Actions({ cutoff, initialNow, foName: 'Officer' });
  const status = () => renderToStaticMarkup(render().props.children[0]);
  const button = () => render().props.children[1].props.children[0].props;
  function clickBlocked() {
    let blocked = false;
    button().onClick({ preventDefault() { blocked = true; } });
    return blocked;
  }

  render();
  const cleanup = effect();
  return { win, doc, timers, pending, advance, fireNext, status, button, clickBlocked, cleanup };
}

for (const hours of [-6, 6]) {
  test(`Send with device clock ${hours} hours from IST server time`, async t => {
    let server = initialNow;
    const { win, doc, timers, pending, advance, fireNext, status, button, clickBlocked, cleanup } =
      mount(t, async () => server, hours);
    await Promise.resolve();
    assert.doesNotMatch(status(), /within 30 minutes|expired/);
    assert.equal(button().disabled, false);
    assert.equal(clickBlocked(), false);
    assert.equal(pending().delay, 60_000);
    fireNext();
    assert.match(status(), /within 30 minutes/);
    assert.equal(pending().delay, 30 * 60_000);
    assert.equal(clickBlocked(), false);

    // Sleep across most of the warning window with the monotonic clock paused.
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    server = cutoff - 1000;
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    assert.equal(pending().delay, 1000);
    assert.equal(clickBlocked(), false);
    if (hours < 0) {
      advance(1000);
      assert.equal(clickBlocked(), true); // click beats the scheduled timer
    } else {
      server = cutoff;
      win.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    }
    assert.match(status(), /Ticket expired/);
    assert.equal(button().disabled, true);
    cleanup();
    assert.equal(timers.size, 0);
  });
}

test('Send advances from the last good sample offline and catches up on reconnect', async t => {
  // The first sample corrects a 40-second lag in the page's initial time.
  const sample = t.mock.fn(async () => cutoff);
  sample.mock.mockImplementationOnce(async () => initialNow + 40_000);
  sample.mock.mockImplementationOnce(async () => { throw new Error('offline'); }, 1);
  const { win, timers, pending, advance, fireNext, status, button, clickBlocked, cleanup } = mount(t, sample);
  await Promise.resolve();
  assert.equal(pending().delay, 20_000);
  advance(5000);
  win.dispatchEvent(new Event('focus'));
  await Promise.resolve();
  assert.equal(sample.mock.callCount(), 2);
  assert.equal(pending().delay, 15_000);
  assert.doesNotMatch(status(), /within 30 minutes|expired/);
  fireNext();
  assert.match(status(), /within 30 minutes/);
  assert.equal(pending().delay, 30 * 60_000);
  assert.equal(button().disabled, false);
  assert.equal(clickBlocked(), false);

  // The elapsed clock paused during sleep; only the online sample sees midnight.
  win.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(sample.mock.callCount(), 3);
  assert.match(status(), /Ticket expired/);
  assert.equal(button().disabled, true);
  assert.equal(clickBlocked(), true);
  assert.equal(timers.size, 0);
  cleanup();
});

test('Send ignores an earlier request that finishes after the reconnect sample', async t => {
  const first = Promise.withResolvers();
  const latest = Promise.withResolvers();
  const sample = t.mock.fn(() => latest.promise);
  sample.mock.mockImplementationOnce(() => first.promise);
  const { win, pending, status, button, clickBlocked, cleanup } = mount(t, sample);
  win.dispatchEvent(new Event('online'));
  assert.equal(sample.mock.callCount(), 2);
  latest.resolve(cutoff - 1000);
  await Promise.resolve();
  const timer = pending();
  assert.equal(timer.delay, 1000);
  assert.match(status(), /within 30 minutes/);

  // Even if the offset cannot move backwards, a stale refresh would replace the timer.
  first.resolve(initialNow);
  await Promise.resolve();
  assert.equal(pending(), timer);
  assert.match(status(), /within 30 minutes/);
  assert.equal(button().disabled, false);
  assert.equal(clickBlocked(), false);
  cleanup();
});

test('Send cannot schedule a timer from a reply after cleanup', async t => {
  const late = Promise.withResolvers();
  const { win, timers, status, cleanup } = mount(t, () => late.promise);
  cleanup();
  assert.equal(timers.size, 0);
  const scheduled = win.setTimeout.mock.callCount();
  late.resolve(cutoff - 1000); // Still before expiry, so a refresh would arm a timer.
  await Promise.resolve();
  assert.equal(win.setTimeout.mock.callCount(), scheduled);
  assert.equal(timers.size, 0);
  assert.doesNotMatch(status(), /within 30 minutes|expired/);
});
