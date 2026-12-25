// Verify saved choice vs device preference, and minimum WCAG contrast for shared text pairs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = file => readFileSync(new URL(`../src/app/${file}`, import.meta.url), 'utf8');
const script = source('layout.tsx').match(/const NO_FLASH_THEME_SCRIPT = `([^`]+)`/)[1];
const listeners = {};
const listen = (key, fn) => { listeners[key] = fn; };
const mq = { matches: true, addEventListener: listen };
let stored, actual;
vm.runInNewContext(script, {
  window: { matchMedia: () => mq, addEventListener: listen },
  document: { documentElement: { setAttribute: (key, value) => { assert.equal(key, 'data-theme'); actual = value; } } },
  localStorage: { getItem: () => stored },
});
assert.equal(actual, 'dark');
mq.matches = false;
listeners.change();
assert.equal(actual, 'light');
stored = 'dark';
listeners.storage({key: 'theme'});
assert.equal(actual, 'dark');
listeners.change();
assert.equal(actual, 'dark');
stored = 'light';
mq.matches = true;
listeners.pageshow();
assert.equal(actual, 'light');
function luminance(hex) {
  const [r,g,b] = hex.match(/../g).map(pair => parseInt(pair,16)/255).map(c => c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
  return .2126*r + .7152*g + .0722*b;
}
const css = source('globals.css');
for (const selector of [':root {', ':root[data-theme="dark"] {']) {
  const rules = css.split(selector)[1].split('}')[0];
  const values = Object.fromEntries([...rules.matchAll(/--([\w-]+): #([0-9a-f]{6});/g)].map(([,key,hex])=>[key,luminance(hex)]));
  const check = (text,bg) => {
    const [a,b] = [values[text],values[bg]].sort((a,b)=>b-a);
    assert.ok((a+.05)/(b+.05)>=4.5, `${selector} ${text} on ${bg}`);
  };
  for (const bg of ['background','canvas','soft-bg','selected-bg']) {
    for (const text of ['foreground','secondary','muted-text','link-text']) check(text,bg);
  }
  for (const tone of ['error','warn','ok','purple','btn','danger']) check(`${tone}-text`,`${tone}-bg`);
}
// Include all route components, shared controls and CSS modules, not just dashboard styles.
const files = readdirSync(new URL('../src/app/', import.meta.url), {recursive: true});
const pages = files.filter(file => /(^|\/)page\.tsx$/.test(file));
assert.ok(pages.length > 0);
assert.match(source('layout.tsx'), /<ThemeToggle\s*\/>/);
for (const file of files.filter(f => /\.(tsx|css)$/.test(f))) {
  if (file === 'globals.css' || file === 'layout.tsx') continue;
  const code = source(file);
  assert.doesNotMatch(code, /(?:colorScheme|color-scheme)\s*:\s*["']?(light|dark)|prefers-color-scheme/, file);
  // Seasonal artwork has white snow and a separate light-only tile palette.
  if (!file.startsWith('christmas/')) {
    assert.doesNotMatch(code, /\bbackground(?:Color|-color)?\s*:\s*["']?(?:#fff(?:fff)?|white)\b/i, file);
  }
}
console.log(`Theme checks passed: ${pages.length} routes, shared controls, saved preferences and colour contrast`);
