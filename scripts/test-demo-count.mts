import assert from 'node:assert/strict';
import { MemoryBackend } from '../src/lib/store/memory';
import { Store } from '../src/lib/store/store';
import { demoPrivacyGuard } from '../src/lib/store/demo-privacy';

const raw = new MemoryBackend();
await raw.append('items', [
  ...Array.from({length:435}, (_, i) => ({ item_id:`IC-${i}`, item_type:'rig' })),
  ...Array.from({length:25}, (_, i) => ({ item_id:`IC-D${i}`, item_type:'rig', current_holder:'private', status:i ? 'with_internal' : 'with_rsm' })),
  { item_id:'other', item_type:'mobile' },
]);
const restricted = new Store(demoPrivacyGuard(raw));
const publicFleet = await restricted.forTypes(['rig']).rigFleet();
assert.equal(publicFleet.hidden,25);
assert.deepEqual(publicFleet.items, await restricted.forTypes(['rig']).list('items'));
assert.doesNotMatch(JSON.stringify(publicFleet), /IC-D|private|with_rsm/);
const full = await new Store(raw).forTypes(['rig']).rigFleet();
assert.equal(full.hidden,0);
for (const fleet of [publicFleet,full]) {
  assert.equal(fleet.items.length + fleet.hidden,460);
  assert.equal(fleet.demos,25);
}
assert.equal((await restricted.forTypes(['mobile']).rigFleet()).demos,0);
console.log('Demo count: 460 total with 25 demos for both views, no restricted rows exposed');
