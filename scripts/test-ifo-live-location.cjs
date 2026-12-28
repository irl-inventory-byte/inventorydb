// node --import tsx scripts/test-ifo-live-location.cjs
const assert = require('node:assert/strict');
const {watchTripLocation,liveFix} = require('../src/app/ifo-trip/live-location');
const {phoneLocation} = require('../src/app/ifo-trip/photo-location');
global.window=Object.assign(new EventTarget(),{isSecureContext:true});
global.document=Object.assign(new EventTarget(),{hidden:false});
const {mock}=require('node:test');
mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
const watchers=[], cleared=[];
let requests=0, stall=false;
const coords={latitude:12.9,longitude:77.6,accuracy:15};
Object.defineProperty(global,'navigator',{value:{geolocation:{
  watchPosition(ok,fail,options){assert.equal(options.maximumAge,5000);return watchers.push({ok,fail})-1;},
  clearWatch(id){cleared.push(id);},
  getCurrentPosition(ok){requests++;if(!stall)ok({coords,timestamp:Date.now()});},
}}});
(async()=>{
  let status='';
  const stop=watchTripLocation(s=>status=s);
  assert.equal(watchers.length,1);
  const fix=(i,age=0,data=coords)=>watchers[i].ok({timestamp:Date.now()-age,coords:data});
  fix(0);assert.match(status,/Live GPS on/);
  assert.equal(await phoneLocation(),coords);assert.equal(requests,0);
  fix(0,0,{...coords,latitude:13});assert.equal((await phoneLocation()).latitude,13);
  mock.timers.tick(3500);assert.equal(requests,1);
  mock.timers.tick(2000);assert.equal(liveFix(),coords);
  fix(0,0,{...coords,accuracy:800});assert.equal(liveFix(),undefined);
  fix(0);document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(liveFix(),undefined);mock.timers.tick(1000);
  assert.deepEqual(cleared,[0]);document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));
  fix(0,0,{...coords,latitude:14}); // obsolete watcher cannot replace the current fix
  assert.equal(await phoneLocation(),coords);assert.equal(requests,1);
  stall=true;mock.timers.tick(5001);assert.equal(liveFix(),undefined);
  const pending=phoneLocation();assert.equal(requests,3);
  fix(1);await new Promise(setImmediate);assert.equal(liveFix(),coords);
  assert.equal(await Promise.race([pending, Promise.resolve('blocked')]),coords);
  watchers[1].fail({code:1});assert.match(status,/blocked/);assert.equal(liveFix(),undefined);
  stop();fix(1);window.dispatchEvent(new Event('pageshow'));assert.equal(liveFix(),undefined);
  assert.deepEqual(cleared,[0,1]);assert.equal(watchers.length,2);
  mock.timers.reset();
  console.log('Live GPS movement, stationary refresh, instant camera return, stale fix expiry, watcher race, denial and cleanup passed');
})();
