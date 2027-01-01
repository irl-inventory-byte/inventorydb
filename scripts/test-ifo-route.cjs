// node --import tsx scripts/test-ifo-route.cjs — local trip, GPS and map fixtures only.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { renderToStaticMarkup } = require('react-dom/server');
const { airportOf, flightMinutes, kmBetween, AIRPORT_WAIT_MIN, whereNow } = require('../src/lib/ifo-trip');
const { deliveries } = require('../src/lib/ifo-stops');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
require.extensions['.css'] = m => m.exports = {};
const hubs = { Pune: [18.52,73.85], Bangalore: [12.93,77.63], Kolhapur: [16.70,74.24] };
const base = {trip_id:'test', ifo_id:'p', travel_date:'2026-12-31', travel_time:'08:00', created_at:'2026-12-30T10:00:00Z',
  items:{rigs:1}, receipt:'/receipt', receipt_at:'2026-12-31T02:00:00Z', photos:{}, mode:'flight'};
let trip;
const roads = [];
stub('../src/lib/authz', {requireRole:async()=>({role:'ifo',personId:'p'})});
stub('../src/lib/ifo-trip-store', {
  currentTrip:async id=>{assert.equal(id,trip.ifo_id);return {trip,more:0};}, getTrip:async id=>id===trip.trip_id ? trip : undefined,
  hubPosition:async city=>({pos:hubs[city]}), airportPosition:async city=>airportOf(city),
  roadMinutes:async (from,to)=>{ roads.push([from,to]); return 37; },
  addCheckIn:async (id,step,c)=>{assert.equal(id,trip.trip_id);trip.checkins[step]=c;return true;},
});
stub('../src/lib/ifo-area',{photoArea:async()=>''});
stub('../src/lib/ifo-stamp-image',{stampTripImage:async file=>file});
stub('../src/lib/report-files',{saveOneFile:async()=>({url:'/shot'})});
stub('next/cache',{revalidatePath:()=>{}});
stub('next/navigation',{redirect:url=>{throw Error(url)}});
stub('../src/app/BackLink',()=>null);
const page = require('../src/app/ifo-trip/page').default;
const {checkIn} = require('../src/app/ifo-trips/actions');
const render = async()=>renderToStaticMarkup(await page({searchParams:Promise.resolve({})}));
async function shot(step, [lat,lng]) {
  const fd = new FormData();
  for (const [key,value] of Object.entries({id:trip.trip_id,step,lat,lng,photoAt:Date.now(),from:'Wrong',to:'Wrong'})) fd.set(key,value);
  fd.set('photo',new File(['sample'],'photo.jpg',{type:'image/jpeg'}));
  await assert.rejects(checkIn(fd),/ok=Saved/);
  const c=trip.checkins[step];
  assert.equal(c.away,0);assert.equal(c.photo,'/shot');assert.match(c.at,/\+05:30$/);
  return c;
}
(async()=>{
  mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-31T08:00:00+05:30')});
  for(const [from,to] of [['Pune','Kolhapur'],['Bangalore','Pune'],['Kolhapur','Bangalore']]) {
    trip={...base,from_city:from,to_city:to,checkins:{}};
    const html=await render();
    assert(html.includes(`Take a photo at the ${from} hub.`));
    assert(html.includes(`Take a photo at the ${from} airport.`));
    assert(html.includes(`Landed in ${to}`) && html.includes(`Reached the ${to} hub`));
    if (from==='Pune') assert.doesNotMatch(html,/Bangalore/);
    const a=airportOf(from), b=airportOf(to);
    const left=await shot('left_hub',hubs[from]);
    assert.deepEqual(roads.at(-1),[hubs[from],a.pos]);assert.deepEqual(left.target,a.pos);
    const flight=await shot('airport',a.pos);
    assert(flight.eta_label.includes(`${a.code} → ${b.code}`));
    assert.equal(Date.parse(flight.eta_at)-Date.parse(flight.at),(AIRPORT_WAIT_MIN+flightMinutes(kmBetween(a.pos,b.pos)))*60000);
    const landed=await shot('landed',b.pos);
    assert.deepEqual(roads.at(-1),[b.pos,hubs[to]]);assert.deepEqual(landed.target,hubs[to]);
    assert((await render()).includes(`Open the way to the ${to} hub in Maps`));
    await shot('arrived',hubs[to]);
  }
  trip={...base,from_city:'Bangalore',to_city:'Kolhapur',mode:'cab',checkins:{},
    stops:['Pune','Kolhapur'].map(city=>({city,items:{rigs:1}}))};
  assert.deepEqual((await shot('left_hub',hubs.Bangalore)).target,hubs.Pune);
  await shot('stop_1',hubs.Pune);
  const onward=await render();
  assert(onward.includes('Take a photo at the Pune hub.') && onward.includes('road time to the Kolhapur hub.'));
  assert.doesNotMatch(onward,/At the airport/);
  const next=await shot('depart_1',hubs.Pune);
  assert.deepEqual(roads.at(-1),[hubs.Pune,hubs.Kolhapur]);
  assert.equal(Date.parse(next.eta_at)-Date.parse(next.at),37*60000);
  const delivery=deliveries(trip)[1];
  assert.equal(delivery.from_city,'Pune');assert.equal(delivery.inbound.hubEta,next.eta_at);
  assert.equal(whereNow(delivery).text,'Left Pune hub · Next: Kolhapur');
  assert((await render()).includes('Open the way to the Kolhapur hub in Maps'));
  await shot('arrived',hubs.Kolhapur);
  console.log('Trip prompts, per-leg GPS, airport pairs, road targets, arrival estimates and onward hub passed');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>mock.timers.reset());
