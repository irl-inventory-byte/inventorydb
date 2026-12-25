// node --import tsx scripts/test-qc-arrival.cjs — isolated bookings, no external writes
const assert = require('node:assert/strict');
const {renderToStaticMarkup: render} = require('react-dom/server');
const {preparationOrder, awaitingRigs} = require('../src/lib/qc-tracker');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
require.extensions['.css'] = m => m.exports = new Proxy({}, {get: (_, key) => key === '__esModule' ? false : key});
const now = Date.now();
const iso = minutes => new Date(now + minutes*60000).toISOString();
const booking = {booking_id:'test',fo_id:'fo',fo_name:'Sample officer', rigs:'1',hub:'blr',report_at:iso(20),created_at:iso(-40),created_by_name:'Ops',note:'Business: Sample store',rig_ids:''};
const data = {qc_tracker:[booking,{...booking,booking_id:'two',fo_name:'Scheduled officer',report_at:iso(5)}],hubs:[{hub_id:'blr',name:'Bangalore',city:'Bangalore'}],qc_checks:[{item_id:'IC-1',qc_status:'pass',recorded_at:iso(-60)}],items:[{item_id:'IC-1',item_type:'rig',status:'in_stock',current_hub:'blr'}]};
const store = {
  forTypes:()=>store, list: async key => data[key] || [],
  getItemsByIds:async()=>new Map([['IC-1',data.items[0]]]),
  upsert:async (key,[row])=>{assert.equal(key,'qc_tracker');data.qc_tracker[0]=row;},
};
stub('../src/lib/store',{getStore:()=>store});
stub('../src/lib/authz',{requireRole:async (...roles)=>{assert(roles.includes('admin'));return {role:'admin',name:'Desk'};}});
stub('../src/app/handover/actions',{});
stub('../src/lib/receipt-archive',{});
stub('next/navigation',{redirect:path=>{throw Error(decodeURIComponent(path.replaceAll('+',' ')));}});
stub('next/cache',{revalidatePath:()=>{}});
stub('../src/app/qc-tracker/RefreshButton',()=>null);
stub('../src/app/FilterForm',()=>null);
const {imStep,startPrep,prepareBooking}=require('../src/app/qc-tracker/actions');
const page=require('../src/app/qc-tracker/page').default;
const find = (n,name) => Array.isArray(n) ? n.map(m=>find(m,name)).find(Boolean) : n?.type?.name===name ? n : n?.props && find(n.props.children,name);
async function view(view, q='') {
  const tree = await page({searchParams:Promise.resolve({view,q})});
  const part = find(tree, view==='qc'?'QcView':'ImView');
  return render(await part.type(part.props));
}
const form = step => { const fd=new FormData();fd.set('id','test');fd.set('step',step);return fd; };
(async()=>{
  const im = await view('im');
  assert.match(im,/>FO reported<\/button>/);
  assert.doesNotMatch(im,/value="handover"/);
  await Promise.all([assert.rejects(imStep(form('reported')),/priority/),assert.rejects(startPrep(form('')), /Preparing/)]);
  const first=data.qc_tracker[0];
  assert(first.reported_at && first.prep_at && awaitingRigs(first));
  assert(preparationOrder({...first,reported_at:iso(-10)},first)<0);
  assert(!awaitingRigs({...first,cancel_at:iso(0)}));
  await assert.rejects(imStep(form('reported')),/Already recorded/);
  await assert.rejects(imStep(form('handover')),/not marked ready/);
  const qc=await view('qc');
  assert.match(qc,/FO reported — make rigs ready/);
  assert.match(qc,/#1 Sample officer/);
  assert.match(await view('qc','scheduled'),/Clear filters and view/);
  const ready=form('');ready.set('ready','1');ready.set('rig','IC-1');
  await assert.rejects(prepareBooking(ready),/rigs are ready/);
  assert.equal(data.qc_tracker[0].reported_at,first.reported_at);
  assert.doesNotMatch(await view('qc'),/FO reported — make rigs ready/);
  assert.match(await view('im'),/value="handover"/);
  console.log('Early arrival, concurrent prep, priority, filters, readiness and handover passed');
})();
