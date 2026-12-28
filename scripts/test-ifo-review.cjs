// node --import tsx scripts/test-ifo-review.cjs — only uses a session-local temporary table.
const assert = require('node:assert/strict');
const {Client} = require('pg');
const db = new Client({connectionString: process.env.DATABASE_URL});
const stub = (path, exports) => { require.cache[require.resolve(path)] = {exports}; };
const {IFO_DESK_EMAILS, photoVerified} = require('../src/lib/ifo-trip');
const owner = {email:IFO_DESK_EMAILS[0], role:'admin', name:'Creator'};
const admin = {email:'admin@example.test',role:'admin',name:'Reviewer'};
let user = owner;
stub('../src/lib/store',{getSwitching:()=>({pool:db})});
stub('../src/lib/store/view-only',{refuseIfViewOnly: async()=>assert(!user.viewOnly)});
stub('../src/lib/authz',{requireRole:async()=>user});
stub('next/cache',{revalidatePath:()=>{}});
const {getTrip, setItemPhoto, approveTripPhoto} = require('../src/lib/ifo-trip-store');
const {verifyPhoto} = require('../src/app/ifo-trips/verify');
const id = 'trip-abcdef12';
const read = ()=>getTrip(id);
const review = (actor,role,key='rigs',url='/one') => {
  user = actor;
  return verifyPhoto(id,key,url,role);
};
async function test() {
  await db.connect();
  try {
    await db.query('create temporary table ifo_trips (like public.ifo_trips including defaults)');
    await db.query('insert into pg_temp.ifo_trips(trip_id, owner_email, photos, checkins) values ($1,$2,$3,$4)',[id,owner.email,{rigs:{url:'/one'}},{airport:{photo:'/two'}}]);
    assert(await review({...admin,viewOnly:true},'admin'));
    assert(await review({...admin,role:'im'},'owner'));
    assert(await review(owner,'admin'));
    assert.equal(await review(owner,'owner'),'');
    assert(await review(owner,'owner'));
    assert(photoVerified((await read()).photos.rigs));
    assert(await review(admin,'admin'));
    const other={...owner,email:IFO_DESK_EMAILS[1],name:'Desk'};
    const {renderToStaticMarkup}=require('react-dom/server');
    require.extensions['.css']=m=>m.exports={};
    const PhotoReview=require('../src/app/ifo-trips/PhotoReview').default;
    const render=photo=>renderToStaticMarkup(PhotoReview({photo,role:'finalOwner',id,slot:'rigs',url:'/one'}));
    for(const prior of [{owner:{email:'creator@example.test',name:'Original',at:'2026-12-27T12:00:00Z'}},
      {admin:{email:other.email,name:'Reviewer',at:'2026-12-27T12:00:00Z'}}]) {
      await db.query('update pg_temp.ifo_trips set photos=$1',[{rigs:{url:'/one',...prior}}]);
      const pending=render((await read()).photos.rigs);
      assert.match(pending,/Approve as owner/);assert.doesNotMatch(pending,/Approve as reviewer|Pending reviewer approval/);
      assert(await review(other,'admin'));
      assert.equal(await review(other,'owner'),'');
      const signed=(await read()).photos.rigs;
      assert.equal(signed.finalOwner.email,other.email);
      assert.deepEqual(signed.owner,prior.owner);assert.deepEqual(signed.admin,prior.admin);
      assert.match(render(signed),/Photo verified/);assert.doesNotMatch(render(signed),/Approve as/);
      assert(await review(owner,'owner'));
    }
    assert(photoVerified((await read()).photos.rigs));
    assert.equal(await review(admin,'admin','airport','/two'),'');
    assert.equal(await review(owner,'owner','airport','/two'),'');
    const before = await read();
    assert(await setItemPhoto(before,'rigs',{url:'/replacement'}));
    assert(await review(owner,'owner'));
    assert(!await approveTripPhoto(before,'rigs',false,'/one','finalOwner',before.photos.rigs.finalOwner));
    const after = await read();
    assert.deepEqual(after.photos.rigs,{url:'/replacement'});
    assert(photoVerified(after.checkins.airport));
    const reviewer={role:'qc',email:'reviewer@example.test',name:'Desk reviewer'};
    const previous=process.env.IFO_REVIEWER_EMAILS;
    try {
      process.env.IFO_REVIEWER_EMAILS=`${owner.email},${reviewer.email}`;
      assert(await review(owner,'admin','rigs','/replacement'));
      assert(await review(reviewer,'owner','rigs','/replacement'));
      assert.equal(await review(reviewer,'admin','rigs','/replacement'),'');
      assert(!photoVerified((await read()).photos.rigs));
      assert.equal(await review(owner,'owner','rigs','/replacement'),'');
      assert(photoVerified((await read()).photos.rigs));
    } finally {
      if(previous===undefined) delete process.env.IFO_REVIEWER_EMAILS;
      else process.env.IFO_REVIEWER_EMAILS=previous;
    }
    console.log('IFO approval permissions, both orders, replacement and stale reviews passed');
  } finally { await db.end(); }
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
