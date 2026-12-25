import assert from 'node:assert/strict';
import {hardwareStockSlot, lowStock, hardwareMessage} from '../src/lib/hardware-alert';
const monday = new Date('2026-12-28T08:30:00Z');
const runs: string[] = [];
for (let i = 0; i < 14; i++) {
  const date = new Date(monday.getTime() + i * 86_400_000);
  const slot = hardwareStockSlot(date, runs.at(-1));
  if (slot) runs.push(slot);
}
assert.deepEqual(runs, ['2026-12-28', '2026-12-31', '2027-01-04', '2027-01-07']);
for (const day of runs) {
  assert.equal(hardwareStockSlot(new Date(`${day}T08:29:59Z`)), null);
  assert.equal(hardwareStockSlot(new Date(`${day}T08:31:00Z`), day), null);
  assert.equal(hardwareStockSlot(new Date(`${day}T08:39:00Z`)), day);
  assert.equal(hardwareStockSlot(new Date(`${day}T08:40:00Z`)), null);
}
const stock=(n:string)=>['1','Part','10','50',n];
assert.deepEqual(lowStock(['NA','','10','12'].map(stock)),[]);
const alerts=lowStock([stock('0'),['2','Cable','25','100','20']]);
assert.deepEqual(alerts,[['1','Part','10','0','50'],['2','Cable','25','20','100']]);
const post=hardwareMessage(alerts,monday);
assert.match(JSON.stringify(post.blocks),/150 units/);
assert.equal(post.channel,'C0D09MT4GJY');
assert.match(JSON.stringify(post.blocks[0]),/Hi <@U0C1DF0EU56>/);
assert.match(JSON.stringify(post.blocks[2]),/cc: <@U0BTUBJUWPL> <@U0AGP7UBJEL> <@U9Y0P66JY>/);
assert.doesNotMatch(JSON.stringify(post),/Automated notification|Please reply in this thread/);
const six = hardwareMessage(lowStock(['0','0','1','2','3','4'].map(stock)),monday);
assert.ok('text' in six.blocks[0]);
assert.ok(six.blocks[0].text.text.endsWith('Hi <@U0C1DF0EU56>,\n6 hardware items are below threshold, including 2 that are out of stock. Please order the minimum order quantity (MOQ) shown for each item.'));
assert.match(post.text,/2 hardware items are below threshold, including 1 that is out of stock/);
console.log('Hardware alerts passed');
