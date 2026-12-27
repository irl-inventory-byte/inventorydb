// node --import tsx scripts/test-dashboard-storage.cjs
const assert = require('node:assert/strict');
const { renderToStaticMarkup } = require('react-dom/server');
require.extensions['.css'] = m => m.exports = {};
const store = require.resolve('../src/lib/store');
require.cache[store] = { exports: { getStore: () => ({ countEvents: async () => [] }) } };
const { SummaryKpis } = require('../src/app/dashboard/summary-kpis');
const card = (capacity,card_type,current_hub='A') => ({ item_type:'sd_card', current_hub,
  attributes:JSON.stringify({capacity,card_type,age:'new'}) });
const items=[card('512gb',' green '),card('256 GB','BLACK'),card(256,'Green'),card(512,null),
  card('1 TB','Green','B'),card(undefined,'Black'),{item_type:'sd_card',attributes:'broken',current_hub:'A'},
  {...card(256,'Green'),item_type:'rig'}];
async function html(props={}) {
  const d={total:items.length,usable:0,utilization:null,waiting:0,outCount:0,lateCards:0,oldestLateHours:null,oldestWaitingDays:null};
  return renderToStaticMarkup(await SummaryKpis({d,items,baselineTotal:25,baselineStorage:{gb256:15,gb512:10},...props}));
}
(async()=>{
  for (const props of [{}, {items:[]}, {hubParam:'A'}, {rigView:true}]) {
    const result = await html(props);
    assert.doesNotMatch(result, /storage-split|SD cards by storage|Total SD cards:|No SD cards recorded/);
    if (!props.rigView) assert.match(result, /Fleet/);
    if (!props.rigView && !props.items) {
      assert.match(result, /256 GB/);
      assert.match(result, /512 GB/);
    }
  }
  console.log('Dashboard: removed storage table, retained Fleet and capacity tiles');
})().catch(e=>{console.error(e);process.exitCode=1});
