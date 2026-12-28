// Exercise trip notes on temporary rows only.
const assert = require('node:assert/strict');
const db = new (require('pg').Client)({connectionString:process.env.DATABASE_URL});
const stub=(file,exports)=>{require.cache[require.resolve(file)]={exports}};
stub('../src/lib/store',{getSwitching:()=>({pool:{query:db.query.bind(db),connect:async()=>({query:db.query.bind(db),release(){}})}})});
stub('../src/lib/store/view-only',{refuseIfViewOnly:async()=>{}});
const {insertTrip,getTrip,listTrips,saveTripPlan,insertReturn}=require('../src/lib/ifo-trip-store');
const {planKey}=require('../src/lib/ifo-trip');
(async()=>{
 await db.connect();
 try {
  await db.query('create temporary table ifo_trips (like public.ifo_trips including defaults)');
  const out={ifo_id:'ifo',ifo_name:'Test',from_city:'Delhi',to_city:'Pune',travel_date:'2099-05-01',travel_time:'11:00',mode:'cab',items:{rigs:1},created_at:'2026-12-28',created_by:'Desk',owner_email:'test@example.test',trip_note:'Fragile <rig>\nHandle with care'};
  const back={...out,from_city:'Pune',to_city:'Delhi',travel_date:'2099-05-03',trip_note:'Collect bags'};
  const id=await insertTrip(out,back);
  const current=await getTrip(id);
  assert.equal(current.trip_note,out.trip_note);
  assert.equal(await saveTripPlan(id,planKey(current),{...out,trip_note:'Edited'}),'');
  assert.equal((await getTrip(id)).trip_note,'Edited');
  assert(await saveTripPlan(id,planKey(current),out));
  const related=(await listTrips()).find(row=>row.return_of===id);
  assert.equal(related.trip_note,back.trip_note);
  const later=await getTrip(await insertTrip({...out,trip_note:undefined}));
  assert.equal(later.trip_note,'');
  const added=await insertReturn(later,back);
  assert.equal((await getTrip(added)).trip_note,'Collect bags');
  console.log('Separate trip notes, blank notes, later return, edits and stale save guard passed');
 } finally {await db.end()}
})().catch(e=>{console.error(e.message);process.exitCode=1});
