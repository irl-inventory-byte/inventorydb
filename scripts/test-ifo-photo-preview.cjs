// node --import tsx scripts/test-ifo-photo-preview.cjs
const assert = require('node:assert/strict');
const React = require('react');
const {renderToStaticMarkup:render} = require('react-dom/server');
const stub = (path, exports) => { require.cache[require.resolve(path)] = {exports}; };
const area = Promise.withResolvers();
const resize = Promise.withResolvers();
let areaCalls=0, gpsCalls=0;
stub('../src/app/ifo-trips/actions',{previewPhotoArea:()=>{areaCalls++;return area.promise;}});
stub('../src/app/shrink-photo',{shrinkInputPhoto:()=>resize.promise});
require.extensions['.css']=m=>m.exports={};
global.window={isSecureContext:true};
Object.defineProperty(global,'navigator',{value:{geolocation:{getCurrentPosition(ok,fail,options){
  gpsCalls++;
  assert.equal(options.maximumAge,0);
  // The precise fix stalls. Only the second fresh location request answers.
  if (!options.enableHighAccuracy) ok({coords:{latitude:12.90001,longitude:77.6,accuracy:30}});
}}}});
const field={files:[new File(['test'],'test.jpg')]};
const hooks=[];
let index=0;
React.useState=initial=>{
  const i=index++;
  if(i>=hooks.length) hooks.push(initial);
  return [hooks[i],value=>hooks[i]=value];
};
React.useRef=initial=>{
  const i=index++;
  return hooks[i]??={current:initial===null?field:initial};
};
React.useEffect=()=>{};
require('react-dom').useFormStatus=()=>({pending:false});
const Field=require('../src/app/ifo-trip/StampedPhotoField').default;
function screen(){ index=0;return Field({button:'Upload photo'}); }
function choose(){screen().props.children[0].props.children[1].props.onChange();}
(async()=>{
  const start=performance.now();
  choose();
  const first=render(screen());
  assert.match(first,/Selected trip photo/);assert.match(first,/IST · Getting GPS/);
  assert.match(first,/type="submit" disabled/);
  const preview=performance.now()-start;
  await new Promise(setImmediate);
  const gps=render(screen());
  const gpsMs=performance.now()-start;
  assert.match(gps,/12.90001° N/);assert.match(gps,/Looking up area/);
  assert.match(gps,/type="submit" disabled/);
  resize.resolve();await new Promise(setImmediate);
  assert.doesNotMatch(render(screen()),/type="submit" disabled/);
  assert(performance.now()-start<1000);
  area.resolve('Test area');await new Promise(setImmediate);
  assert.match(render(screen()),/Test area/);
  choose();assert.doesNotMatch(render(screen()),/12.90001° N/);
  await new Promise(setImmediate);
  assert.match(render(screen()),/Test area/);assert.equal(areaCalls,1);assert.equal(gpsCalls,4);
  console.log(`Simulated preview markup ${Math.round(preview)} ms; simulated immediate fallback coordinates in ${Math.round(gpsMs)} ms, slow area did not block button.`);
})();
