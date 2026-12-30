// node --import tsx scripts/test-dashboard-storage.cjs
const assert = require('node:assert/strict');
const { renderToStaticMarkup } = require('react-dom/server');
require.extensions['.css'] = m => m.exports = {};
const store = require.resolve('../src/lib/store');
require.cache[store] = { exports: { getStore: () => ({ countEvents: async () => [] }) } };
const { SummaryKpis } = require('../src/app/dashboard/summary-kpis');
const { teamCardSplit, belongsToTeam } = require('../src/lib/rig-team-cards');
const TeamCards = require('../src/app/dashboard/TeamCards').default;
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
  const stock = [card(256,'Black'),card('256 gb','BLACK'),card(512,'black'),card('512GB',' green ')];
  const groups = teamCardSplit(stock);
  assert.deepEqual(groups.map(g=>[g.colour,g.count,g.pct,g.sizes]),[
    ['Black',3,75,[{storage:'256 GB',count:2,pct:67},{storage:'512 GB',count:1,pct:33}]],
    ['Green',1,25,[{storage:'512 GB',count:1,pct:100}]],
  ]);
  const popup = renderToStaticMarkup(TeamCards({groups}));
  const blackSplit = popup.split('aria-label="Black storage split"')[1].split('aria-label="Green SD cards"')[0];
  assert.match(blackSplit,/>256 GB<\/span>.*<b>2<\/b><small>67%<\/small>.*>512 GB<\/span>.*<b>1<\/b><small>33%<\/small>/);
  const only256 = renderToStaticMarkup(TeamCards({groups:teamCardSplit([card(256,'Black')])}));
  assert.match(only256,/Black 512 GB: 0 cards, 0% of Black/);
  assert.match(popup,/rigCards=Black&amp;storage=256[+]GB/);
  assert.match(popup,/rigCards=Black&amp;storage=512[+]GB/);
  assert.match(popup,/rigCards=Green&amp;storage=512[+]GB/);
  assert.doesNotMatch(popup,/rigCards=Green&amp;storage=256|Check saved size/);
  const [black,green]=teamCardSplit(items);
  assert.deepEqual([black.count,black.check,green.count,green.check],[4,2,3,2]);
  assert.deepEqual(teamCardSplit([{item_type:'rig'}]),[]);
  const hubs = new Set(['A']);
  const inTeam = (status,sub_team,current_hub) => belongsToTeam({status,sub_team,current_hub},'rig',hubs);
  assert(inTeam('in_stock','','A') && inTeam('with_rig','rig','B'));
  assert(!inTeam('in_stock','','B') && !inTeam('with_rig','productivity','A'));
  console.log('Rig team: storage percentages within colour, scoped inventory links and invalid sizes passed');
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
