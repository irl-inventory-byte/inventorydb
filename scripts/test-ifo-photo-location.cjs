// node --import tsx scripts/test-ifo-photo-location.cjs
const assert = require('node:assert/strict');
const { phoneLocation } = require('../src/app/ifo-trip/photo-location');
const { parsePhotoLocation } = require('../src/lib/ifo-trip');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const trip = { trip_id:'t', ifo_id:'p', items:{rigs:1} };
const sharp = require('sharp');
const {photoStamp} = require('../src/lib/ifo-stamp');
let stored, image, writes = 0;
stub('../src/lib/authz', {requireRole:async role => {assert.equal(role,'ifo');return {personId:'p'};}});
stub('../src/lib/ifo-trip-store', {getTrip:async()=>trip,hubPosition:async()=>undefined,airportPosition:async()=>undefined,addCheckIn:async(id,step,c)=>{assert.equal(step,'left_hub');stored=c;return true;}, setItemPhoto:async (t,key,data)=>{
  assert.equal(t,trip); assert.equal(key,'rigs'); stored = data; return true;
}});
stub('../src/lib/report-files', {saveOneFile:async(file)=>{image=file;writes++; return {url:'/sample',name:'rig.jpg'};}});
stub('next/cache',{revalidatePath:()=>{}});
stub('next/navigation',{redirect:path=>{throw Error(path);}});
const {uploadItemPhoto, checkIn, previewPhotoArea} = require('../src/app/ifo-trips/actions');
(async()=>{
  let lookups=0;
  global.fetch=async url=>{
    lookups++;
    if (!url.includes('lat=12.900&lon=77.600')) throw Error('unavailable');
    return Response.json({features:[{properties:{district:'Jayanagar',city:'Bengaluru'}}]});
  };
  const area='Jayanagar, Bengaluru';
  assert.equal(await previewPhotoArea('91','4'),undefined);
  assert.equal(lookups,0);
  assert.equal(await previewPhotoArea('12.90001','77.60001'),area);
  global.window = {isSecureContext:true};
  const coords = {latitude:12.9,longitude:77.6};
  let calls = 0;
  Object.defineProperty(global,'navigator',{value:{geolocation:{getCurrentPosition(ok,fail,opts){
    assert.equal(opts.maximumAge,0);calls++;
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
  assert.equal(parsePhotoLocation('0','0'),null);
  const fd = new FormData();
  fd.set('id','t'); fd.set('key','rigs'); fd.set('lat','12.9');
  fd.set('photo',new File(['mock'],'rig.jpg',{type:'image/jpeg'}));
  await assert.rejects(uploadItemPhoto(fd),/GPS\+coordinates\+are\+required/);
  assert.equal(writes,0);
  fd.set('skipLocation','yes');
  await assert.rejects(uploadItemPhoto(fd),/GPS\+coordinates\+are\+required/);
  fd.set('lng','77.6');
  fd.set('photoAt', String(Date.now()-3600000));
  await assert.rejects(uploadItemPhoto(fd),/Photo\+time/);
  fd.set('photoAt', String(Date.now()));
  await assert.rejects(uploadItemPhoto(fd),/Could\+not\+stamp/);
  assert.equal(writes,0);
  const bytes=await sharp({create:{width:600,height:800,channels:3,background:'#fff'}}).jpeg().toBuffer();
  fd.set('photo',new File([bytes],'rig.jpg',{type:'image/jpeg'}));
  async function rejectInvalidGps(action) {
    const before=writes;
    for(const [lat,lng] of [['',''],['','77.6'],['12.9',''],['0','0'],['91','77'],['12','181'],['NaN','77']]) {
      fd.set('lat',lat);fd.set('lng',lng);
      await assert.rejects(action(fd),/GPS\+coordinates\+are\+required/);
      assert.equal(writes,before);
    }
    fd.set('lat','12.9');fd.set('lng','77.6');
  }
  await rejectInvalidGps(uploadItemPhoto);
  await assert.rejects(uploadItemPhoto(fd),/Photo\+and\+location\+saved/);
  assert.deepEqual(stored.location,{lat:12.9,lng:77.6,area});
  const inspect=async()=>{
    assert.equal(image.type,'image/jpeg');
    const meta=await sharp(Buffer.from(await image.arrayBuffer())).metadata();
    assert.equal(meta.width,600);assert.equal(meta.height,926);
  };
  await inspect();
  const stamp=photoStamp(Date.parse('2026-12-27T19:05:00Z'),stored.location);
  assert.equal(stamp.day,'28 Dec 2026');assert.match(stamp.time,/12:35:00 AM/);
  assert.match(stamp.position,/12.90000° N.*77.60000° E/);
  trip.photos={rigs:stored};trip.receipt='/receipt';trip.checkins={};
  fd.set('step','left_hub');
  await rejectInvalidGps(checkIn);
  await assert.rejects(checkIn(fd),/ok=Saved/);
  assert.equal(writes,2);assert.equal(stored.lat,12.9);await inspect();
  assert.equal(stored.area,area);assert.equal(lookups,1);
  assert.equal(await previewPhotoArea('15','73'),undefined);
  const {stampSvg}=require('../src/lib/ifo-stamp');
  assert.match(stampSvg(Date.now(),stored).svg,/Jayanagar, Bengaluru/);
  assert.match(stampSvg(Date.now(),{lat:15,lng:73}).svg,/Area unavailable/);
  assert.match(stampSvg(Date.now(),{...stored,area:'A & B'}).svg,/A &amp; B/);
  console.log('IFO stamp, item and check-in uploads, GPS, IST and invalid input checks passed');
})();
