// node --import tsx scripts/test-ifo-photo-location.cjs
const assert = require('node:assert/strict');
const { phoneLocation } = require('../src/app/ifo-trip/photo-location');
const { parsePhotoLocation } = require('../src/lib/ifo-trip');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const trip = { trip_id:'t', ifo_id:'p', items:{rigs:1} };
let stored, writes = 0;
stub('../src/lib/authz', {requireRole:async role => {assert.equal(role,'ifo');return {personId:'p'};}});
stub('../src/lib/ifo-trip-store', {getTrip:async()=>trip, setItemPhoto:async (t,key,data)=>{
  assert.equal(t,trip); assert.equal(key,'rigs'); stored = data; return true;
}});
stub('../src/lib/report-files', {saveOneFile:async()=>{writes++; return {url:'/sample',name:'rig.jpg'};}});
stub('next/cache',{revalidatePath:()=>{}});
stub('next/navigation',{redirect:path=>{throw Error(path);}});
const {uploadItemPhoto} = require('../src/app/ifo-trips/actions');
(async()=>{
  global.window = {isSecureContext:true};
  const coords = {latitude:12.9,longitude:77.6};
  let calls = 0;
  Object.defineProperty(global,'navigator',{value:{geolocation:{getCurrentPosition(ok,fail,opts){
    calls++;
    if(opts.enableHighAccuracy) fail({code:3}); else ok({coords});
  }}}});
  assert.deepEqual(await phoneLocation(),coords);
  assert.equal(calls,2);
  navigator.geolocation.getCurrentPosition=(_,fail)=>fail({code:1});
  await assert.rejects(phoneLocation(),/blocked/);
  navigator.geolocation.getCurrentPosition=(_,fail)=>fail({code:3});
  await assert.rejects(phoneLocation(),/timed out/);
  assert.equal(parsePhotoLocation('91','1'),null);
  assert.equal(parsePhotoLocation('0','181'),null);
  assert.deepEqual(parsePhotoLocation('0','0'),{lat:0,lng:0});
  const fd = new FormData();
  fd.set('id','t'); fd.set('key','rigs'); fd.set('lat','12.9');
  fd.set('photo',new File(['mock'],'rig.jpg',{type:'image/jpeg'}));
  await assert.rejects(uploadItemPhoto(fd),/Location\+missing/);
  assert.equal(writes,0);
  fd.set('lng','77.6');
  await assert.rejects(uploadItemPhoto(fd),/Photo\+and\+location\+saved/);
  assert.deepEqual(stored.location,{lat:12.9,lng:77.6});
  fd.set('skipLocation','yes');
  await assert.rejects(uploadItemPhoto(fd),/without\+location/);
  assert.equal(stored.location,null);
  console.log('IFO location permissions, retry, validation, storage and replacement passed');
})();
