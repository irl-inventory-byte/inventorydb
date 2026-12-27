// node --import tsx --test scripts/test-booking-clock.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
require.extensions['.css'] = m => { m.exports = {}; };
const start = Date.parse('2026-12-26T12:00:30+05:30');
const time = { ticketTime: async () => start };
require.cache[require.resolve('../src/app/handover/send/ticket-time')] = { exports: time };
const { BookingClock, BookingNow } = require('../src/app/qc-tracker/BookingClock');
const Field = require('../src/app/qc-tracker/DateTimeField').default;

for (const { hours, pageshow, invalid, hidden } of [
  { hours: -6 }, { hours: 6 }, { hours: 0, pageshow: true },
  { hours: 0, invalid: NaN }, { hours: 0, invalid: Infinity },
  { hours: 0, hidden: true },
]) {
  const title = invalid !== undefined
    ? `Booking warnings keep ticking after ${invalid} and resync on the next valid response`
    : hidden
    ? 'Hidden booking ignores focus, online and persisted pageshow until one visible refresh'
    : pageshow
    ? 'Only a persisted pageshow refreshes an elapsed booking without focus or visibility changes'
    : `IST booking warning through sleep and reconnect with device skew ${hours}h`;
  test(title, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start + hours * 3600_000 });
    const win = global.window = new EventTarget();
    global.document = new EventTarget();
    t.after(() => { delete global.window; delete global.document; });
    let timer, effect, elapsed = 0, index = 0;
    const state = [];
    win.setTimeout = t.mock.fn((run, delay) => (timer = { run, delay }));
    win.clearTimeout = () => { timer = undefined; };
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.method(React, 'useEffect', fn => { effect = fn; });
    t.mock.method(React, 'useState', initial => {
      const i = index++;
      state[i] ??= initial;
      return [state[i], value => { state[i] = value; }];
    });
    let now;
    t.mock.method(React, 'useContext', context => {
      assert.equal(context, BookingNow);
      return now;
    });
    function render(initial = '') {
      index = 0;
      now = BookingClock({ initialNow: start - 120_000 }).props.value;
      return Field({ initial, name: 'report_at', label: 'Reporting' });
    }
    const change = (i, value) => render().props.children[1].props.children[i].props.onChange({ target: { value } });
    const warns = initial => renderToStaticMarkup(render(initial)).includes('Time must be later than now');
    render();
    const cleanup = effect();
    await Promise.resolve();
    change(0, '2026-12-26');
    change(1, '1159');
    assert.equal(warns(), true);
    assert.equal(warns('2026-12-26T11:59'), false);
    change(1, '1200');
    assert.equal(warns('2026-12-26T11:59'), true);
    change(1, '120');
    assert.equal(warns(), false);
    change(1, '1201');
    assert.equal(warns(), false);
    assert.equal(timer.delay, 30_000);
    if (invalid !== undefined) {
      // Refresh partway through the minute. A bad sample must not move the
      // cutoff or replace the timer set from the last good server time.
      const refresh = t.mock.method(time, 'ticketTime', async () => start + 105_000);
      elapsed += 5_000;
      refresh.mock.mockImplementationOnce(async () => invalid);
      const calls = refresh.mock.callCount();
      win.dispatchEvent(new Event('focus'));
      const pending = timer;
      await Promise.resolve();
      assert.equal(refresh.mock.callCount(), calls + 1);
      assert.equal(timer, pending, `${invalid} replaced the minute timer`);
      assert.equal(timer.delay, 30_000 - elapsed);
      assert.equal(warns(), false);
      assert.equal(now, start + elapsed);
      change(1, '1200');
      assert.equal(warns(), true);
      change(1, '1201');
      elapsed += timer.delay;
      timer.run();
      assert.equal(warns(), true);
      assert.equal(now, start + 30_000);
      assert.equal(timer.delay, 60_000);
      change(1, '1202');
      assert.equal(warns(), false);
      win.dispatchEvent(new Event('online'));
      await Promise.resolve();
      assert.equal(warns(), true);
      assert.equal(now, start + 105_000);
      assert.equal(timer.delay, 45_000);
      cleanup();
      return;
    }
    elapsed += timer.delay;
    timer.run();
    assert.equal(warns(), true);
    change(0, '2026-12-27');
    assert.equal(warns(), false);

    // Sleep past tomorrow's 12:01 without advancing performance.now() or firing timers.
    function checkBooking(expectedNow, warning) {
      const field = render();
      assert.equal(now, expectedNow);
      const [date, clock] = field.props.children[1].props.children;
      assert.equal(date.props.value, '2026-12-27');
      assert.equal(clock.props.value, '12:01');
      assert.equal(field.props.children[2].props.value, '2026-12-27T12:01');
      assert.equal(renderToStaticMarkup(field).includes('Time must be later than now'), warning);
    }
    const beforeSleep = start + elapsed;
    const sleep = 24 * 3600_000 + 75_000;
    const reconnected = beforeSleep + sleep;
    const sample = t.mock.method(time, 'ticketTime', () => Promise.resolve(reconnected));
    const show = persisted => win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    if (pageshow) {
      show(false);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 0);
      checkBooking(beforeSleep, false);

      // The cached page missed the cutoff; only pageshow can resync it here.
      t.mock.timers.tick(sleep);
      checkBooking(beforeSleep, false);
      show(true);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 1);
      checkBooking(reconnected, true);
      assert.equal(timer.delay, 45_000);

      // A malformed restore sample must not poison the 12:02:15 server clock.
      change(1, '1203');
      sample.mock.mockImplementationOnce(async () => NaN);
      show(true);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 2);
      assert.equal(warns(), false);
      assert.equal(now, reconnected);
      assert.equal(timer.delay, 45_000);
      elapsed += timer.delay;
      timer.run();
      assert.equal(warns(), true);
      assert.equal(now, reconnected + 45_000);

      change(1, '1204');
      assert.equal(warns(), false);
      const recovered = reconnected + 120_000;
      sample.mock.mockImplementationOnce(async () => recovered);
      show(true);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 3);
      assert.equal(warns(), true);
      assert.equal(now, recovered);
      assert.equal(timer.delay, 45_000);

      // Leave during another restore, before the server time arrives.
      let resolveRestore;
      sample.mock.mockImplementationOnce(() => new Promise(resolve => { resolveRestore = resolve; }));
      show(true);
      assert.equal(sample.mock.callCount(), 4);
      cleanup();
      assert.equal(timer, undefined);
      resolveRestore(recovered + 10_000);
      await Promise.resolve();
      assert.equal(timer, undefined, 'late pageshow response restarted the clock');

      show(false);
      show(true);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 4, 'pageshow requested time after cleanup');
      assert.equal(timer, undefined);
      return;
    }
    document.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    t.mock.timers.tick(sleep);
    if (hidden) {
      win.dispatchEvent(new Event('focus'));
      win.dispatchEvent(new Event('online'));
      show(true);
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 0, 'hidden page requested time');
      checkBooking(beforeSleep, false);

      document.hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      assert.equal(sample.mock.callCount(), 1);
      checkBooking(reconnected, true);
      assert.equal(timer.delay, 45_000);
      cleanup();
      return;
    }
    sample.mock.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    document.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    assert.equal(sample.mock.callCount(), 1);
    checkBooking(beforeSleep, false);

    let resolveLate;
    sample.mock.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve; }));
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('online'));
    await Promise.resolve();
    assert.equal(sample.mock.callCount(), 3);
    checkBooking(reconnected, true);
    assert.equal(timer.delay, 45_000);

    // A lower timestamp would be ignored by the monotonic offset even without
    // the request-order guard. Use a higher one to exercise that guard.
    resolveLate(reconnected + 10_000);
    await Promise.resolve();
    checkBooking(reconnected, true);
    assert.equal(timer.delay, 45_000);

    // Advance the same mounted field through midnight IST, not device midnight.
    const inputs = initial => render(initial).props.children[1].props.children.map(input => input.props);
    elapsed += Date.parse('2026-12-27T23:59:00+05:30') - reconnected;
    timer.run();
    change(0, '2026-12-27');
    change(1, '2359');
    assert.equal(inputs()[0].min, '2026-12-27');
    elapsed += timer.delay;
    timer.run();
    const [date, clock] = inputs();
    assert.equal(date.min, '2026-12-28');
    assert.equal(date.value, '2026-12-27');
    assert.equal(clock.value, '23:59');
    assert.equal(render().props.children[2].props.value, '2026-12-27T23:59');
    assert.equal(inputs('2026-12-27T23:59')[0].min, '2026-12-27');
    assert.equal(warns('2026-12-27T23:59'), false);
    assert.equal(inputs('2026-12-29T10:00')[0].min, '2026-12-28');

    // Leave while the newest request is pending, so only cleanup invalidates it.
    let resolveAfterLeave;
    sample.mock.mockImplementationOnce(() => new Promise(resolve => { resolveAfterLeave = resolve; }));
    win.dispatchEvent(new Event('focus'));
    assert.equal(sample.mock.callCount(), 4);
    const scheduled = win.setTimeout.mock.callCount();
    cleanup();
    function assertStopped() {
      assert.equal(timer, undefined);
      assert.equal(win.setTimeout.mock.callCount(), scheduled);
      assert.equal(sample.mock.callCount(), 4);
    }
    assertStopped();
    resolveAfterLeave(now + 20_000);
    await Promise.resolve();
    assertStopped();

    document.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('online'));
    await Promise.resolve();
    assertStopped();
  });
}
