// node --import tsx scripts/test-ifo-performance.cjs — signed-in server render, synthetic data only.
const assert = require('node:assert/strict');
const {renderToStaticMarkup} = require('react-dom/server');
const stub = (path, exports) => {require.cache[require.resolve(path)] = {exports};};
require.extensions['.css'] = m => m.exports = {};
const {IFO_DESK_EMAILS} = require('../src/lib/ifo-trip');
const user = {role:'admin',email:IFO_DESK_EMAILS[0]};
const stamp='2026-12-28T11:00:00+05:30';
const trips = Array.from({length:500},(_,i)=>({
  trip_id:`trip-${String(i).padStart(8,'0')}`, ifo_id:'sample', ifo_name:`Courier #${i}#`,
  from_city:'Pune', to_city:'Delhi', owner_email:user.email, created_at:stamp,
  travel_date:'2026-12-28', travel_time:'08:00', mode:'flight', items:{rigs:1},
  photos:{rigs:{url:`/photo/${i}`,at:stamp}}, receipt:`/receipt/${i}`,receipt_at:stamp,
  checkins:Object.fromEntries(['left_hub','airport','landed','arrived'].map(k=>[k,{photo:`/photo/${i}/${k}`,at:stamp}])),
  received:{rigs:1},result:'ok',received_at:stamp,
}));
stub('../src/lib/store',{getStore:()=>({list:async()=>[]})});
stub('../src/lib/authz',{requireRole:async()=>user});
stub('../src/lib/ifo-trip-store',{listTrips:async()=>trips,activeTripsForTurns:async()=>trips});
stub('../src/app/ifo-trips/actions',{createTrip(){},addReturn(){},cancelTrip(){},confirmArrival(){}});
stub('../src/app/BackLink',()=>null);
stub('../src/app/FilterForm',({children})=>children);
const desk = require('../src/app/ifo-trips/page').default;
const arrivals = require('../src/app/ifo-trips/arrivals/page').default;
async function render(page,params={}) {
  return renderToStaticMarkup(await page({searchParams:Promise.resolve(params)}));
}
(async()=>{
  for (const [label, page] of [['Desk',desk],['Arrivals',arrivals]]) {
    const start=performance.now();
    const html=await render(page);
    console.log(`${label}: ${Math.round(performance.now()-start)} ms, ${Buffer.byteLength(html)} bytes, ${(html.match(/<img /g)??[]).length} photo elements`);
    assert(html.includes('Page 1 of 25') && html.includes('page=2#'));
    assert(html.includes('Courier #0#') && !html.includes('Courier #20#'));
    assert.equal((html.match(/<img /g)??[]).length,100);
    assert(Buffer.byteLength(html)<200000);
    const last=await render(page,{page:'999',city:'Delhi',ifo:'sample',date:'2026-12-28'});
    assert(last.includes('Courier #499#') && last.includes('Page 25 of 25'));
    assert(last.includes(page===desk ? 'page=24&amp;ifo=sample#trips' : 'page=24#history'));
    if(page===arrivals) assert(last.includes('city=Delhi&amp;ifo=sample&amp;date=2026-12-28&amp;page=24'));
  }
  trips[499].result='';
  const queue=await render(arrivals);
  assert(queue.includes('Courier #499#') && queue.includes('Confirm IFO reached'));
  assert(queue.includes('loading=\"lazy\"'));
  console.log('Bounded history, navigation, filters and off-page arrival checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
