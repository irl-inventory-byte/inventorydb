// node --import tsx scripts/test-new-year.mjs — simulate a dashboard left open across the switch.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const w = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true }).window;
Object.assign(global, { document: w.document, window: w, IS_REACT_ACT_ENVIRONMENT: true });
const load = createRequire(import.meta.url);
load.extensions['.css'] = m => m.exports = new Proxy({}, { get: (_, key) => key === '__esModule' ? false : key });
const Countdown = load('../src/app/new-year/Countdown').default;
const root = load('react-dom/client').createRoot(document.querySelector('#root'));
const start = Date.parse('2026-12-31T02:30:00Z'); // 08:00 IST
const midnight = Date.parse('2026-12-31T18:30:00Z');
const values = () => Array.from(document.querySelectorAll('[role=timer] b'), b => b.textContent);
const tick = ms => act(() => mock.timers.tick(ms));
function visibility(hidden) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  act(() => document.dispatchEvent(new w.Event('visibilitychange')));
}
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start - 1001 });
try {
  act(() => root.render(React.createElement(React.Fragment, null,
    React.createElement(Countdown, { initialTime: Date.now() }),
    React.createElement(Countdown, { initialTime: Date.now(), grouped: true }),
  )));
  assert.equal(document.querySelector('#root').childElementCount, 0);
  tick(1000);
  assert.equal(document.querySelector('#root').childElementCount, 0, 'Normal home and grouped views until 08:00 IST');
  tick(1);
  assert(document.querySelector('section.gala .dial'));
  assert(document.querySelector('#ny-burst'));
  assert(!document.querySelector('#ny-lights'));
  assert(document.querySelector('.gala[hidden]'));
  assert.deepEqual(values(), ['00','16','00','00']);
  tick(1000);
  assert.deepEqual(values(), ['00','15','59','59']);
  visibility(true);
  tick(midnight - Date.now() - 16000);
  visibility(false);
  assert.equal(document.querySelector('section').dataset.finale, 'false');
  tick(1000);
  assert.equal(document.querySelector('section').dataset.finale, 'true');
  tick(14999);
  assert.deepEqual(values(), ['00','00','00','01']);
  tick(1);
  assert.deepEqual(values(), []);
  assert.equal(document.querySelector('[role=status]').textContent, 'Happy New Year!2027');
  assert.deepEqual(Array.from(document.querySelectorAll('.hand'), h => h.style.rotate), ['0deg','0deg','0deg']);
  console.log('Passed 08:00 IST theme switch, grouped view, tab resume, final 15 seconds and midnight.');
} finally {
  act(() => root.unmount());
  mock.timers.reset();
  w.close();
}
