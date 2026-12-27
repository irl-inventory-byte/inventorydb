// Isolated reservation moves: node --import tsx scripts/test-qc-reassign.cjs
const assert = require('node:assert/strict');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement } = require('react');
const { allocationVersion,canIssue } = require('../src/lib/qc-cycle');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
require.extensions['.css'] = m => m.exports = {};
let role = 'im', viewOnly = false, rows, writes=0;
const now = new Date().toISOString();
const source = {booking_id:'late',fo_id:'one',fo_name:'Later FO',hub:'hub',rigs:'2',rig_ids:'IC-11;IC-12',ready_at:now,prep_at:now,created_at:new Date(Date.now()-86400000).toISOString(),report_at:now};
const target = {booking_id:'early',fo_id:'two',fo_name:'Early FO',hub:'hub',rigs:'1',rig_ids:'',reported_at:now,report_at:now};
const item = {item_id:'IC-11',current_hub:'hub',item_type:'rig',status:'in_stock'};
const qc = {item_id:'IC-11',qc_status:'pass',recorded_at:now};
const store = {
 list: async tab=>({qc_tracker:rows,people:[],qc_checks:[qc]})[tab],
 getItemsByIds:async()=>new Map([[item.item_id,item]]),
 upsert:async(tab,list)=>{assert.equal(tab,'qc_tracker');assert.equal(list.length,2);writes++;rows=list;},
};
stub('../src/lib/store',{getStore:()=>store});
stub('../src/lib/authz',{requireRole:async (...roles)=>{assert.deepEqual([...roles].sort(),['admin','im','qc']);return {role,name:'Desk',viewOnly};}});
stub('next/navigation',{redirect:p=>{throw Error(decodeURIComponent(p.replaceAll('+',' ')));}});
stub('next/cache',{revalidatePath:()=>{}});
const {reassignRig} = require('../src/app/qc-tracker/actions');
const Panel = require('../src/app/qc-tracker/ReassignRig').default;
function form(){const fd=new FormData();for(const [k,v] of Object.entries({from:'late',to:'early',rig:'IC-11',sourceVersion:allocationVersion(rows[0]),targetVersion:allocationVersion(rows[1]),confirm:'yes'}))fd.set(k,v);return fd;}
(async()=>{
 rows=[source,target];
 const tickets=rows.map(b=>({id:b.booking_id,fo:b.fo_id,hub:b.hub,name:b.fo_name,label:b.fo_name,rigs:b.rig_ids.split(';').filter(Boolean),version:allocationVersion(b),count:Number(b.rigs)}));
 const html=renderToStaticMarkup(createElement(Panel,{tickets,initialRig:'IC-11',view:'im'}));
 assert.match(html,/IC-11 · Later FO/);assert.match(html,/Early FO/);assert.match(html,/New FO and ticket/);
 const {JSDOM}=require('jsdom');
 const {window}=new JSDOM('<main></main>');
 const {document}=window;
 Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true});
 const {act}=require('react');
 const root=require('react-dom/client').createRoot(document.querySelector('main'));
 act(()=>root.render(createElement(Panel,{tickets,initialRig:'IC-11',view:'im'})));
 const select=document.querySelector('select[name=to]');
 act(()=>{select.value='early';select.dispatchEvent(new window.Event('change',{bubbles:true}));});
 assert.match(document.body.textContent,/IC-11: Later FO → Early FO/);
 const confirmation=document.querySelector('input[name=confirm]');
 assert(confirmation.required && !confirmation.checked);
 act(()=>confirmation.click());
 assert.equal(new window.FormData(document.querySelector('form')).get('confirm'),'yes');
 act(()=>root.unmount());
 window.close();
 delete globalThis.window;delete globalThis.document;delete globalThis.IS_REACT_ACT_ENVIRONMENT;
 for(role of ['im','qc','admin']){
   rows=[source,target];const fd=form();
   await assert.rejects(reassignRig(fd),/reassigned to Early FO/);
   assert.equal(rows[0].rig_ids,'IC-12');assert.equal(rows[0].ready_at,'');assert(!rows[0].cancel_at);
   assert.equal(rows[1].rig_ids,'IC-11');assert(canIssue(rows[1]));assert(!rows[1].issued_at);assert(!canIssue(rows[0]));
   for(const r of rows)assert.match(r.edit_reason,/Reassigned IC-11.*Desk/);
   await assert.rejects(reassignRig(fd),/changed/);
 }
 rows=[source,{...target,rig_ids:'IC-21'}];const replace=form();
 await assert.rejects(reassignRig(replace),/replacement selection/);
 replace.set('remove','IC-21');await assert.rejects(reassignRig(replace),/reassigned/);
 assert.equal(rows[1].rig_ids,'IC-11');assert.match(rows[1].edit_reason,/released IC-21/);
 for(const patch of [{handover_owner:'active'},{issued_at:now},{issue_batch:'done'},{cancel_at:now},{hub:'elsewhere'},{report_at:'2001-01-01T12:00:00+05:30'}]){
   rows=[{...source,...patch},target];await assert.rejects(reassignRig(form()),/unavailable/);
   rows=[source,{...target,...patch}];await assert.rejects(reassignRig(form()),/unavailable/);
 }
 rows=[source,target];const stale=form();rows=[source,{...target,fo_id:'changed'}];await assert.rejects(reassignRig(stale),/changed/);
 viewOnly=true;await assert.rejects(reassignRig(form()),/cannot reassign/);viewOnly=false;
 item.status='with_fo';await assert.rejects(reassignRig(form()),/in stock/);item.status='in_stock';
 qc.qc_status='fail';await assert.rejects(reassignRig(form()),/QC passed/);qc.qc_status='repaired';
 assert.equal(writes,4);
 const concurrent=await Promise.allSettled([reassignRig(form()),reassignRig(form())]);assert.equal(writes,5);assert.equal(concurrent.filter(r=>/reassigned to/.test(r.reason.message)).length,1);
 console.log('Reassignment permissions, replacement, custody, stale forms and concurrent confirmation passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
