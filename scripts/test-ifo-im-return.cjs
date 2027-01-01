// node --import tsx scripts/test-ifo-im-return.cjs — use only a temporary trip table.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { renderToStaticMarkup: render } = require('react-dom/server');
const db = new Client({connectionString:process.env.DATABASE_URL});
const stub=(path,exports)=>{require.cache[require.resolve(path)]={exports}};
require.extensions['.css']=m=>m.exports={};
const user={role:'im',email:'desk@example.test',personId:'desk',name:'Desk'};
const hubs=['Pune','Kolhapur','Bangalore'].map(city=>({city,name:city,hub_id:city,active:'true'}));
const person={person_id:'desk',name:'Desk',hub:'Pune'};
const pool={query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
stub('../src/lib/authz',{requireRole:async()=>user});
stub('../src/lib/store',{getStore:()=>({list:async tab=>tab==='hubs'?hubs:[person]}),getSwitching:()=>({pool})});
stub('../src/lib/store/view-only',{refuseIfViewOnly:async()=>assert(!user.viewOnly)});
stub('next/navigation',{redirect:path=>{throw Error(decodeURIComponent(path.replaceAll('+',' ')))}});
stub('next/cache',{revalidatePath:()=>{}});
stub('../src/app/BackLink',()=>null);
stub('../src/app/FilterForm',({children})=>children);
stub('../src/lib/report-files',{});
const {createImReturn}=require('../src/app/ifo-trips/actions');
const {listTrips,currentTrip}=require('../src/lib/ifo-trip-store');
const {reviewRole}=require('../src/lib/ifo-review');
const {returnOptions}=require('../src/app/ifo-trips/return-options');
const page=require('../src/app/ifo-trips/arrivals/page').default;
const display=async()=>render(await page({searchParams:Promise.resolve({})}));
(async()=>{
  await db.connect();
  try {
    await db.query('create temporary table ifo_trips (like public.ifo_trips including defaults)');
    const id='trip-1234abcd';
    await db.query(`insert into pg_temp.ifo_trips(trip_id,ifo_id,ifo_name,from_city,to_city,travel_date,travel_time,mode,items,checkins,owner_email)
      values($1,'courier','Test IFO','Bangalore','Pune','2026-01-01','12:00','cab',$2,$3,'owner@example.test')`,[id,{rigs:3},{arrived:{at:'2026-01-01T18:00:00+05:30',photo:'/arrival'}}]);
    const [going]=await listTrips();
    assert.equal(returnOptions([{...going,checkins:{}}],'Pune').length,0);
    assert.equal(returnOptions([{...going,cancel_at:'cancelled'}],'Pune').length,0);
    assert.equal(returnOptions([going,{...going,trip_id:'another',to_city:'Kolhapur',checkins:{arrived:{at:'2026-01-02T18:00:00+05:30'}}}],'Pune').length,0);
    const before=await display();
    for(const city of ['Pune','Kolhapur'])assert(before.includes(`<option>${city}</option>`));
    const form=before.split('<h2>Create return trip</h2>')[1].split('</form>')[0];
    assert.equal((form.match(/<select/g)||[]).length,1);
    assert.equal((form.match(/type="number"/g)||[]).length,7);
    assert.doesNotMatch(form,/name="(mode|date|time|from|to)"/);
    const fd=new FormData(); fd.set('arrival',id);
    await assert.rejects(createImReturn(fd),/at least one/);
    fd.set('n_rigs','-1'); await assert.rejects(createImReturn(fd),/whole number/);
    fd.set('n_rigs','2');fd.set('to','Delhi');fd.set('mode','flight');fd.set('date','2099-01-01');
    user.role='qc';await assert.rejects(createImReturn(fd),/denied/);user.role='im';
    person.hub='Kolhapur';await assert.rejects(createImReturn(fd),/no longer available/);person.hub='Pune';
    const start=Date.now()-1000;
    await assert.rejects(createImReturn(fd),/ok=Return created/);
    await assert.rejects(createImReturn(fd),/already has a return/);
    const trips=await listTrips({ifoId:'courier'});assert.equal(trips.length,2);
    const back=trips.find(tr=>tr.return_of===id);
    assert.deepEqual(back.items,{rigs:2});assert.equal(back.mode,'cab');
    assert.equal(back.from_city,'Pune');assert.equal(back.to_city,'Bangalore');
    assert(Date.parse(back.created_at)>=start && Date.parse(back.created_at)<=Date.now());
    assert.equal(`${back.travel_date}T${back.travel_time}`,back.created_at.slice(0,16));
    assert.match(back.created_at,/\+05:30$/);
    assert.equal(await reviewRole(user,back),'owner');
    assert.equal(await reviewRole({...user,email:'other@example.test'},back),undefined);
    const after=await display();assert.match(after,/Returns I created \(1\)/);assert.doesNotMatch(after,/name="arrival"/);
    // A single current-trip read must respect ownership, scheduling, and the
    // return gate, including immediately after a change to the going trip.
    const read = () => currentTrip('courier');
    assert.equal((await currentTrip('someone-else')).trip,undefined);
    assert.equal((await read()).trip.trip_id,back.trip_id);
    assert.equal((await read()).going.trip_id,id);
    await db.query(`update pg_temp.ifo_trips set checkins='{}' where trip_id=$1`,[id]);
    assert.equal((await read()).trip.trip_id,id);
    assert.equal((await read()).more,0);
    await db.query(`insert into pg_temp.ifo_trips(trip_id,ifo_id,travel_date,travel_time,created_at)
      values ('earlier','courier','2026-01-01','08:00','2026-01-01'),('later','courier','2026-02-01','11:00','2026-01-02')`);
    const active=await read();
    assert.equal(active.trip.trip_id,'earlier');
    assert.equal(active.more,2);
    await db.query(`update pg_temp.ifo_trips set result='ok'`);
    assert.equal((await read()).trip.trip_id,back.trip_id);
    await db.query(`update pg_temp.ifo_trips set cancel_at='cancelled'`);
    assert.equal((await read()).trip,undefined);
    console.log('IM return page, validation, access, route, submission time, counts, duplicate and photo ownership passed');
  } finally {await db.end()}
})().catch(e=>{console.error(e);process.exitCode=1});
