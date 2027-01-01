// Run with node --import tsx. Stub external writes, not the handover planner or action.
const assert = require('node:assert/strict');
const stub=(path,exports)=>{require.cache[require.resolve(path)]={exports}};
const {mock}=require('node:test');
const midnight=Date.parse('2026-12-26T00:00:00+05:30');
mock.timers.enable({apis:['Date'],now:midnight-600000});
const now=new Date().toISOString();
let email='first@example.test', role='im';
const booking={handover_owner:email,handover_name:'Manager',booking_id:'visit',report_at:now,reported_at:now,ready_at:now,rigs:'1',rig_ids:'IC-104',fo_id:'fo',fo_name:'Officer'};
const item={item_id:'IC-104',item_type:'rig',status:'pending',current_hub:'blr',current_holder:'im',last_event_id:'incoming'};
const data={qc_tracker:[booking],people:[{person_id:'fo',role:'fo',name:'Officer',linked_user:'officer@example.test'},{person_id:'im',role:'im',name:'Manager'}],users:[],hubs:[{hub_id:'blr',name:'Bangalore'},{hub_id:'other',name:'Other'}],qc_checks:[{item_id:'IC-104',qc_status:'repaired',recorded_at:now}]};
const {Store}=require('../src/lib/store/store');
const {CachedBackend}=require('../src/lib/store/cached');
const batches=[];
const testStore=new Store({commitQcIssue:async(events,items,issue)=>{
  batches.push({events,items});
  data.qc_tracker=[issue];
}});
const store={forTypes:()=>store,list:async tab=>data[tab],events:async()=>[],getItemsByIds:async()=>new Map([[item.item_id,item],[item.item_id.toLowerCase(),item]]),
  upsert:async(tab,rows)=>{assert.equal(tab,'qc_tracker');data[tab]=rows},appendRows:async()=>{},commitBatch:testStore.commitBatch.bind(testStore)};
let active=store;
stub('../src/lib/store',{getStore:()=>active});
stub('../src/lib/authz',{requireRole:async(...roles)=>{assert(roles.includes('im'));return {email,role,personId:role==='qc'?'qc':'im',name:'Manager'}}});
let receiptFor;
stub('../src/lib/receipt-archive',{archiveReceipt:(_id,_base,options)=>{receiptFor=options?.qcFo;}});
let scheduleReceipt=()=>{};
stub('next/server',{after:task=>scheduleReceipt(task)});
stub('next/headers',{headers:async()=>new Headers()});
stub('next/cache',{revalidatePath:()=>{}});
stub('next/navigation',{redirect:path=>{throw Error(decodeURIComponent(path.replaceAll('+',' ')))}});
require.extensions['.css']=m=>m.exports={};
stub('../src/app/CameraScanButton',()=>null);
const {createElement}=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const QcSendActions=require('../src/app/handover/send/QcSendActions').default;
const {reportingCutoff}=require('../src/lib/qc-tracker');
const cutoff=reportingCutoff(booking.report_at);
assert.equal(cutoff,midnight);
function actions(initialNow) {
  return renderToStaticMarkup(createElement(QcSendActions,{cutoff,initialNow,foName:booking.fo_name}));
}
const early=actions(midnight-31*60000);
assert.match(early,/midnight IST at the end of 25 Dec 2026/);
assert.doesNotMatch(early,/within 30 minutes|disabled/);
const soon=actions(midnight-30*60000);
assert.match(soon,/within 30 minutes/);
assert.doesNotMatch(soon,/disabled/);
const closed=actions(midnight);
assert.match(closed,/Ticket expired/);
assert.match(closed,/href="\/qc-tracker\?view=records"/);
assert.match(closed,/<button[^>]*disabled/);
const ScanBox=require('../src/app/handover/ScanBox').default;
function scanBox(hub,initialText){
  return createElement(ScanBox,{mode:'send',id:'scanned',hub,initialText,items:[{id:'IC-104',type:'rig',status:'pending',hub:'blr',confirmReceipt:true}]});
}
function scan(hub){return renderToStaticMarkup(scanBox(hub,'IC-104'))}
assert.match(scan('blr'),/name="confirmReceipt"/);
assert.doesNotMatch(scan('other'),/name="confirmReceipt"/);

function testOpenTab(suspended) {
  const {JSDOM}=require('jsdom');
  const {act}=require('react');
  const {window}=new JSDOM('<main></main>',{pretendToBeVisual:true});
  const {document}=window;
  const initialNow=midnight-31*60000;
  mock.timers.enable({apis:['Date','setTimeout'],now:initialNow});
  // The warning now measures elapsed time with performance.now, not Date.now.
  const elapsed = mock.method(performance, 'now', () => Date.now() - initialNow);
  Object.assign(window,{setTimeout,clearTimeout});
  Object.assign(globalThis,{window,self:window,document,IS_REACT_ACT_ENVIRONMENT:true});
  const {createRoot}=require('react-dom/client');
  const root=createRoot(document.querySelector('main'));
  try {
    act(()=>root.render(createElement('form',null,scanBox('blr',''),
      createElement(QcSendActions,{cutoff,initialNow,foName:booking.fo_name}))));
    const form=document.querySelector('form');
    const scanned=form.elements.scanned;
    // Simulate a scanner edit through React's input event, not initial props.
    const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;
    act(()=>{
      setter.call(scanned,'IC-104');
      scanned.dispatchEvent(new window.Event('input',{bubbles:true}));
    });
    act(()=>form.elements.confirmReceipt.click());
    function check(message,disabled) {
      assert.equal(document.querySelector('form'),form);
      assert.equal(form.elements.scanned,scanned);
      assert.equal(scanned.value,'IC-104');
      assert.equal(form.elements.confirmReceipt.checked,true);
      assert.match(form.querySelector('[role=status]').textContent,message);
      assert.equal(form.querySelector('button[type=submit]').disabled,disabled);
    }
    check(/^Send before/,false);
    if (suspended) {
      function visibility(state) {
        Object.defineProperty(document,'visibilityState',{configurable:true,value:state});
        Object.defineProperty(document,'hidden',{configurable:true,value:state==='hidden'});
        act(()=>{document.dispatchEvent(new window.Event('visibilitychange'))});
      }
      visibility('hidden');
      // Jump the wall clock without delivering any pending timer callbacks.
      mock.timers.setTime(midnight+60000);
      check(/^Send before/,false);
      visibility('visible');
    } else {
      const tick=ms=>act(()=>{mock.timers.tick(ms)});
      tick(59999);
      check(/^Send before/,false);
      tick(1);
      check(/within 30 minutes/,false);
      tick(30*60000-1);
      check(/within 30 minutes/,false);
      tick(1);
    }
    check(/Ticket expired/,true);
    assert(form.querySelector('[role=status] a[href="/qc-tracker?view=records"]'));
  } finally {
    act(()=>root.unmount());
    window.close();
    delete globalThis.window;
    delete globalThis.self;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    elapsed.mock.restore();
    mock.timers.reset();
  }
}
const {sendCards,sendFromDesk}=require('../src/app/handover/actions');
const {summarizeBatch}=require('../src/lib/receipt');
function checkoutReceipt(batch) {
 const id=batch.events.find(e=>e.action==='check_out').batch_id;
 return summarizeBatch(batch.events,batch.items,data.hubs,id);
}
async function pendingArrival(){
 const ticket={...booking,handover_owner:'',reported_at:'',reported_by:''};
 const other={...ticket,booking_id:'later',rig_ids:'IC-205'};
 data.qc_tracker=[other,ticket];
 const request=()=>{const fd=new FormData();for(const [key,val] of Object.entries({
   scanned:'ic-104',fromHub:'blr',hub:'blr',recipientRole:'fo',recipient:'fo',confirmReceipt:'IC-104',note:'Keep the scan',maskAndHeadcap:'yes'
 }))fd.set(key,val);return fd;};
 const unanswered=request();unanswered.delete('maskAndHeadcap');
 await assert.rejects(sendFromDesk(unanswered),/Choose Yes or No for Face Mask and Headcap/);
 const prompt=await sendFromDesk(request());
 assert.equal(prompt.id,'visit');
 assert.equal(prompt.fo,'Officer');
 assert.deepEqual(prompt.rigs,['IC-104']);
 assert.equal(batches.length,0);assert.equal(ticket.reported_at,'');
 const confirmed=()=>{const fd=request();fd.set('qcBooking',prompt.id);fd.set('arrivalVersion',prompt.version);return fd};
 data.qc_tracker=[other,{...ticket,ready_at:''}];
 await assert.rejects(sendFromDesk(confirmed()),/ticket changed/);
 data.qc_tracker=[other,ticket];
 const missing=confirmed();missing.delete('confirmReceipt');
 await assert.rejects(sendFromDesk(missing),/Confirm physical receipt/);
 assert.equal(batches.length,0);assert.equal(ticket.reported_at,'');
 await assert.rejects(sendFromDesk(confirmed()),/Assets issued.*ticket=visit/);
 assert.equal(batches.length,1);
 assert.equal(checkoutReceipt(batches[0]).accessories,'Face Mask and Headcap issued to the FO.');
 assert.equal(checkoutReceipt(batches[0]).note,'Keep the scan');
 assert.equal(batches[0].events.find(e=>e.action==='receive').note,'Received before field checkout');
 const issued=data.qc_tracker[0];assert.equal(issued.booking_id,'visit');
 assert(issued.reported_at && issued.issued_at);assert.equal(issued.reported_by,'Manager');
 assert.equal(other.reported_at,'');
 await assert.rejects(sendFromDesk(confirmed()),/already issued/);
 assert.equal(batches.length,1);
 batches.length=0;data.qc_tracker=[booking];
 console.log('Direct Send confirmation, exact ticket, stale allocation, receipt and duplicate protection passed');
}
const {allocationVersion}=require('../src/lib/qc-cycle');
const {recipientProfile,recipientVersion}=require('../src/app/handover/send/recipient');
async function send(extra={}) {
 const form=new FormData();for(const [k,v] of Object.entries({qcBooking:'visit',scanned:'IC-104',fromHub:'blr',hub:'blr',recipientRole:'fo',recipient:'fo',maskAndHeadcap:extra.recipientRole==='ifo'?[]:'no',...extra})) {
   for(const value of [v].flat()) form.append(k,value);
 }
 const row=(await active.list('qc_tracker')).find(t=>t.booking_id===form.get('qcBooking'));
 const picked=(await active.list('people')).find(p=>p.person_id===form.get('recipient'));
 if(row){
   if(!form.has('ticketReview'))form.set('ticketReview',allocationVersion(row));
   if(picked && !form.has('confirmedRecipient'))form.set('confirmedRecipient',recipientVersion(recipientProfile(picked),form.get('hub')));
 }
 return sendCards(form);
}
// A fresh Store and expiry module for each restart. In the database suite a
// trigger rejects the actual tracker UPDATE after the event and item writes.
async function trackerFailure(scratch) {
 const {MemoryBackend}=require('../src/lib/store/memory');
 const {PostgresBackend,createPool}=require('../src/lib/store/postgres');
 if(scratch) assert.match(new URL(process.env.DATABASE_URL).pathname,/^\/inventorydb_test_\d+_\d+$/);
 const pool=scratch ? createPool(process.env.DATABASE_URL) : null;
 const memory=new MemoryBackend();
 const restart=()=>{
   const backend=pool ? new PostgresBackend(pool) : memory;
   active=new Store(new CachedBackend(backend));
   delete require.cache[require.resolve('../src/lib/qc-expiry')];
   return require('../src/lib/qc-expiry').expireTickets;
 };
 try {
   mock.timers.setTime(midnight-1000);
   restart();
   const retry={...booking,booking_id:'retry',rig_ids:'IC-105',reported_at:'',handover_owner:'',handover_name:''};
   await active.upsert('qc_tracker',[booking,retry]);
   await active.upsert('items',[item,{...item,item_id:'IC-105'}]);
   for(const tab of ['people','hubs']) await active.upsert(tab,data[tab]);
   await active.upsert('qc_checks',[item.item_id,'IC-105'].map((item_id,i)=>({
     check_id:`qc-${i}`,item_id,qc_status:'repaired',recorded_at:now,
   })));
   if(pool) {
     await pool.query(`create function reject_issue() returns trigger language plpgsql as $$
       begin
         if not exists(select 1 from items where item_id='IC-104' and status='with_fo') or
            not exists(select 1 from events where batch_id=new.issue_batch and action='check_out') then
           raise exception 'expected staged custody';
         end if;
         raise exception 'tracker write failed';
       end $$;
       create trigger fail_issue before update on qc_tracker for each row
       when (new.issued_at <> '') execute function reject_issue()`);
   } else {
     memory.commitQcIssue=async()=>{throw Error('tracker write failed')};
   }
   let receipts=0;
   scheduleReceipt=()=>receipts++;
   await assert.rejects(send({confirmReceipt:item.item_id}),/tracker write failed/);
   assert.equal(receipts,0);
   if(pool) await pool.query('drop trigger fail_issue on qc_tracker; drop function reject_issue()');
   else delete memory.commitQcIssue;
   restart();
   const ticket=async id=>(await active.list('qc_tracker')).find(b=>b.booking_id===id);
   const failed=await ticket('visit');
   assert.equal(failed.handover_owner,email);
   assert(!failed.issued_at && !failed.issue_batch && !failed.hand_at && !failed.cancel_at);
   assert.equal((await active.getItem(item.item_id)).last_event_id,'incoming');
   assert.equal((await active.events({itemIds:[item.item_id]})).length,0);
   const second={qcBooking:'retry',scanned:'IC-105',confirmReceipt:'IC-105'};
   const deskForm=()=>{const fd=new FormData();for(const [k,v] of Object.entries({scanned:'IC-105',confirmReceipt:'IC-105',recipientRole:'fo',recipient:'fo',hub:'blr',fromHub:'blr',maskAndHeadcap:'no'}))fd.set(k,v);return fd};
   const preview=await sendFromDesk(deskForm());
   assert.equal(preview.id,'retry');
   assert(!(await ticket('retry')).reported_at);
   const confirmed=deskForm();confirmed.set('qcBooking',preview.id);confirmed.set('arrivalVersion',preview.version);
   await assert.rejects(sendFromDesk(confirmed),/Assets issued/);
   assert.equal(receipts,1);
   assert.equal((await active.getItem('IC-105')).current_holder,'fo');
   assert((await ticket('retry')).issued_at);
   // A correction and the inventory change must survive the same restart, or neither.
   const third={...booking,booking_id:'correct',rig_ids:'IC-106',hand_at:now,hand_by:'Original IM'};
   await active.upsert('qc_tracker',[third]);
   await active.upsert('items',[{...item,item_id:'IC-106',status:'in_stock'}]);
   await active.upsert('qc_checks',[{check_id:'qc-correct',item_id:'IC-106',qc_status:'pass',recorded_at:now}]);
   await assert.rejects(send({qcBooking:'correct',recipient:'new-fo',scanned:'IC-106'}),/Assets issued to New officer/);
   const sweep=restart();
   const corrected=await ticket('correct');
   assert.equal(corrected.hand_at,now);assert.equal(corrected.hand_by,'Original IM');assert.notEqual(corrected.hand_at,corrected.issued_at);
   assert.equal(corrected.fo_id,'new-fo');assert.equal(corrected.fo_name,'New officer');
   assert.equal(corrected.fo_phone,'123456');assert.equal(corrected.edit_count,'1');
   assert.match(corrected.edit_reason,/Recipient corrected/);
   assert.equal((await active.getItem('IC-106')).current_holder,corrected.fo_id);
   mock.timers.setTime(midnight);
   await sweep();
   assert((await ticket('visit')).cancel_at);
   assert.equal((await active.getItem(item.item_id)).status,'pending');
   const issued=await ticket('retry');
   assert(issued.reported_at && issued.reported_by==='Manager');
   const events=await active.events({itemIds:['IC-105']});
   assert(issued.issued_at && !issued.cancel_at && issued.issue_batch);
   assert.equal(events.length,2);
   assert.equal(events.find(e=>e.action==='check_out').batch_id,issued.issue_batch);
   await assert.rejects(send(second),/already issued/);
   assert.equal((await active.events({itemIds:['IC-105']})).length,2);
   role='qc';
   try { await require('./qc-return-checks.cjs')(active,now,require('../src/app/qc-tracker/actions').saveTicket, next => {role=next}); }
   finally { role='im'; }
   try { await require('./qc-swap-checks.cjs')(active,send,next => {role=next}); }
   finally { role='im'; }
   if(pool) {
     // Exercise the separate Supabase RPC body without Supabase-specific grants.
     // Roll back the entire probe so direct PostgreSQL summaries stay intact.
     const sql=require('node:fs').readFileSync(require.resolve('../supabase/commit-qc-issue.sql'),'utf8');
     const client=await pool.connect();
     try {
       await client.query(sql.slice(0,sql.indexOf('revoke execute')));
       await client.query("update qc_tracker set issued_at='', issue_batch='' where booking_id='retry'");
       await client.query("update items set status='pending' where item_id='IC-105'");
       const copy=events.map(e=>({...e,event_id:`copy-${e.event_id}`}));
       await client.query('select public.commit_qc_issue($1,$2,$3)',[
         JSON.stringify(copy),JSON.stringify([await active.getItem('IC-105')]),issued,
       ]);
       const result=await client.query("select issue_batch,status from qc_tracker,items where booking_id='retry' and item_id='IC-105'");
       assert.deepEqual(result.rows,[{issue_batch:issued.issue_batch,status:'with_fo'}]);
     } finally {
       await client.query('rollback');
       client.release();
     }
     const backend=new PostgresBackend(pool);
     const testRigs=['IC-104','IC-105','IC-106','IC-701','IC-702','IC-133','IC-134','IC-135','IC-321','IC-322'];
     for(const id of testRigs) await backend.deleteItemAndHistory(id);
     for(const id of ['visit','retry','correct','return','prior','swap']) await backend.deleteRow('qc_tracker',id);
     for(const row of await active.list('qc_checks')) {
       if(testRigs.includes(row.item_id)) await backend.deleteRow('qc_checks',row.check_id);
     }
     for(const person of data.people) await backend.deleteRow('people',person.person_id);
     for(const hub of data.hubs) await backend.deleteRow('hubs',hub.hub_id);
   }
   console.log(`QC tracker rollback and restart before expiry passed (${scratch?'PostgreSQL':'memory'})`);
 } finally {
   active=store;
   if(pool) await pool.end();
 }
}
async function pendingIfoPair(){
 const ids=['IC-282','IC-329'];
 const rigs=ids.map(item_id=>({...item,item_id}));
 const lookup=store.getItemsByIds;
 store.getItemsByIds=async()=>new Map(rigs.map(r=>[r.item_id,r]));
 data.people.push({person_id:'ifo',role:'ifo',name:'Field courier',linked_user:'courier@example.test'});
 data.qc_checks.push(...ids.map((item_id,i)=>({item_id,qc_status:i?'repaired':'pass',recorded_at:now})));
 data.qc_tracker=[{...booking,fo_id:'ifo',fo_name:'Field courier',rig_ids:ids.join(';'),rigs:'2'}];
 const request={scanned:ids.join('\n'),recipientRole:'ifo',recipient:'ifo',confirmReceipt:ids};
 await assert.rejects(send({...request,confirmReceipt:ids[0]}),/Confirm physical receipt.*IC-329/);
 await assert.rejects(send({...request,fromHub:'other'}),/different hub/);
 assert.equal(batches.length,0);assert(!data.qc_tracker[0].issued_at);
 await assert.rejects(send(request),/Assets issued to Field courier/);
 assert.equal(batches.length,1);
 for(const id of ids){
   const events=batches[0].events.filter(e=>e.item_id===id);
   assert.deepEqual(events.map(e=>e.action),['receive','check_out']);
   assert.equal(events[1].batch_id,data.qc_tracker[0].issue_batch);
   const saved=batches[0].items.find(r=>r.item_id===id);
   assert.equal(saved.current_holder,'ifo');assert.equal(saved.status,'traveling');
 }
 store.getItemsByIds=lookup;data.people.pop();data.qc_checks.splice(-2);data.qc_tracker=[booking];batches.length=0;
 console.log('Two pending IFO rigs: receipt, hub, checkout and custody passed');
}
(async()=>{
 await pendingArrival();
 await pendingIfoPair();
 const newFo={person_id:'new-fo',name:'New officer',role:'fo',mobile:'123456',linked_user:'new@example.test',hub:'blr'};
 data.people.push(newFo);
 const change={recipient:newFo.person_id,confirmReceipt:item.item_id};
 await assert.rejects(send({...change,ticketReview:''}),/not confirmed/);
 await assert.rejects(send({...change,confirmedRecipient:'stale'}),/current recipient/);
 newFo.linked_user='';await assert.rejects(send(change),/current recipient/);newFo.linked_user='new@example.test';
 data.qc_tracker=[{...booking,handover_owner:''}];
 await assert.rejects(send(change),/Only the assigned IM/);
 data.qc_tracker=[booking,{...booking,booking_id:'duplicate',rig_ids:'IC-108',fo_id:newFo.person_id}];
 await assert.rejects(send(change),/already has an open booking/);
 data.qc_tracker=[booking];
 await assert.rejects(send({...change,confirmReceipt:''}),/Confirm physical receipt/);
 assert.equal(batches.length,0);assert.equal(data.qc_tracker[0].fo_id,'fo');
 for (const who of ['im','admin']) {
   role=who;email=role==='admin'?'admin@example.test':booking.handover_owner;
   scheduleReceipt=task=>task();receiptFor=undefined;
   await assert.rejects(send(change),/Assets issued to New officer/);
   assert.equal(receiptFor,newFo.person_id);
   assert.equal(data.qc_tracker[0].fo_id,newFo.person_id);
   assert.match(data.qc_tracker[0].edit_reason,/Officer .*→ New officer/);
   assert.equal(batches[0].items[0].current_holder,newFo.person_id);
   assert.equal(batches[0].events.at(-1).to_id,newFo.person_id);
   await assert.rejects(send(change),/already issued/);
   data.qc_tracker=[booking];batches.length=0;
 }
 scheduleReceipt=()=>{};role='im';
 console.log('Assigned IM and admin corrections, receipt, role checks, confirmation and stale profile checks passed');
 email='second@example.test';
 await assert.rejects(send({confirmReceipt:'IC-104'}),/Only that person/);
 await assert.rejects(send({qcBooking:'',confirmReceipt:'IC-104'}),/Only that person/);
 email=booking.handover_owner;
 await assert.rejects(send(),/send\?qcBooking=visit&error=Confirm physical receipt/);
 await assert.rejects(send({confirmReceipt:'IC-104',fromHub:'other'}),/different hub/);
 await assert.rejects(send({recipient:'wrong'}),/no longer matches/);
 await assert.rejects(send({qcBooking:'',recipient:'wrong'}),/handover\/send\?error=.*different FO.*move=IC-104/);
 const other={...item,item_id:'IC-105',status:'in_stock'};
 store.getItemsByIds=async()=>new Map([[item.item_id,item],[other.item_id,other]]);
 await assert.rejects(send({scanned:'IC-104\nIC-105',confirmReceipt:'IC-104'}),/Not allocated to this ticket: IC-105/);
 data.qc_checks[0].qc_status='fail';
 await assert.rejects(send({confirmReceipt:'IC-104'}),/error=/);
 data.qc_checks[0].qc_status='repaired';
 assert.equal(batches.length,0);assert(!booking.hand_at);
 await assert.rejects(send({qcBooking:'',confirmReceipt:'IC-104'}),/qc-tracker\?view=im&ok=Assets issued.*ticket=visit/);
 assert.equal(data.qc_tracker[0].handover_owner,'');
 assert.deepEqual(batches[0].events.map(e=>e.action),['receive','check_out']);
 assert.equal(checkoutReceipt(batches[0]).note,'');
 assert.equal(batches[0].items[0].status,'with_fo');
 assert.equal(data.qc_tracker[0].issue_batch,batches[0].events[1].batch_id);
 assert(data.qc_tracker[0].hand_at && data.qc_tracker[0].issued_at);
 await assert.rejects(send(),/already issued/);assert.equal(batches.length,1);
 data.qc_tracker=[booking];item.status='in_stock';
 for(const answer of [[], 'invalid', ['yes','no']]){
   await assert.rejects(send({maskAndHeadcap:answer}),/Choose Yes or No for Face Mask and Headcap/);
 }
 assert.equal(batches.length,1);assert(!data.qc_tracker[0].issued_at);
 await assert.rejects(send({note:'Original note'}),/qc-tracker\?view=im&ok=Assets issued.*ticket=visit/);
 assert.deepEqual(batches[1].events.map(e=>e.action),['check_out']);
 assert.equal(checkoutReceipt(batches[1]).note,'Original note');
 assert.equal(checkoutReceipt(batches[1]).accessories,'');
 // After reconciliation the old ticket is historical, even before FO clear out.
 const old={...booking,booking_id:'old',fo_id:'previous',fo_name:'Previous',issued_at:now,issue_batch:'old-batch'};
 const fresh={...booking,booking_id:'new',rig_ids:'IC-104;IC-105',rigs:'2'};
 data.people.push({person_id:'previous',role:'fo',name:'Previous'});
 data.qc_tracker=[old,fresh];
 data.items=[item,other];
 const SendPage=require('../src/app/handover/send/page').default;
 const page=await SendPage({searchParams:Promise.resolve({qcBooking:'new'})});
 const markup=renderToStaticMarkup(page);
 assert.match(markup,/<strong>Officer<\/strong> — officer@example\.test/);

 assert.match(markup,/Review recipient/);
 assert.match(markup,/name="recipient" value="fo"/);
 assert.equal(markup.match(/name="maskAndHeadcap"/g).length,2);
 assert.doesNotMatch(markup,/value="previous"|aria-label="Person"/);
 assert.match(markup,/<summary><strong>Officer<\/strong>/);
 data.qc_checks.push({item_id:other.item_id,qc_status:'pass',recorded_at:now});
 await assert.rejects(send({qcBooking:'old'}),/one booking|already issued/);
 await assert.rejects(send({qcBooking:'',scanned:'IC-104\nIC-105',recipient:'previous'}),/different FO/);
 assert.equal(batches.length,2);
 await assert.rejects(send({qcBooking:'',scanned:'IC-104\nIC-105',maskAndHeadcap:'yes'}),/ticket=new/);
 assert.equal(checkoutReceipt(batches.at(-1)).accessories,'Face Mask and Headcap issued to the FO.');
 assert.equal(checkoutReceipt(batches.at(-1)).note,'');
 assert(batches.at(-1).events.every(e=>e.note==='Face Mask and Headcap issued to the FO.'));
 assert.deepEqual(batches[2].items.map(i=>i.current_holder),['fo','fo']);
 assert.deepEqual(batches[2].events.map(e=>e.to_id),['fo','fo']);
 assert.equal(data.qc_tracker[0].booking_id,'new');
 assert.equal(old.issue_batch,'old-batch');
 const prior={...old,ready_at:new Date(Date.now()-60000).toISOString(),issue_batch:'',issued_at:''};
 const returned={...fresh,rig_ids:'IC-104;IC-105;IC-106',rigs:'3'};
 const third={...item,item_id:'IC-106'};
 data.qc_tracker=[prior,returned];
 data.qc_checks.push({item_id:third.item_id,qc_status:'pass',recorded_at:now},
   {item_id:item.item_id,qc_status:'qc_pending',recorded_at:new Date(Date.now()-30000).toISOString()});
 store.getItemsByIds=async()=>new Map([item,other,third].map(r=>[r.item_id,r]));
 await assert.rejects(send({qcBooking:'old',recipient:'previous'}),/one booking|no longer ready/);
 await assert.rejects(send({qcBooking:'',scanned:'IC-104\nIC-105\nIC-106'}),/ticket=new/);
 assert.deepEqual(batches[3].events.map(e=>e.to_id),['fo','fo','fo']);
 assert.equal(prior.issued_at,'');
 // A stale form must fail even if validation began while still eligible.
 data.qc_tracker=[booking];
 data.qc_checks=[{item_id:item.item_id,qc_status:'pass',recorded_at:now}];
 const list=store.list;
 store.list=async tab=>{if(tab==='users') mock.timers.setTime(midnight);return list(tab)};
 await assert.rejects(send(),/expired at midnight IST/);
 await assert.rejects(send(),/cancelled/);
 assert.equal(batches.length,4);
 store.list=list;
 // A commit already admitted before midnight wins over a simultaneous sweep.
 mock.timers.setTime(midnight-1);
 const {expireTickets}=require('../src/lib/qc-expiry');
 const commit=store.commitBatch;
 let sweep;
 store.commitBatch=async (...args)=>{
   mock.timers.setTime(midnight);
   sweep=expireTickets();
   await commit(...args);
 };
 await assert.rejects(send(),/Assets issued/);
 await sweep;
 assert.equal(batches.length,5);
 assert.equal(batches[4].items[0].current_holder,'fo');
 assert(data.qc_tracker[0].issued_at && !data.qc_tracker[0].cancel_at);
 // No issue if custody fails. Once committed, neither side effect can leave
 // the ticket open, even for a combined physical receipt and checkout.
 mock.timers.setTime(midnight-1);
 data.qc_tracker=[booking];
 item.status='pending';
 data.qc_checks[0].qc_status='repaired';
 store.commitBatch=async()=>{throw Error('checkout failed')};
 await assert.rejects(send({confirmReceipt:item.item_id}),/checkout failed/);
 assert.deepEqual(data.qc_tracker,[booking]);
 assert.equal(batches.length,5);
 store.commitBatch=commit;
 for(const failure of ['history','receipt']){
   mock.timers.setTime(midnight-1);
   data.qc_tracker=[booking];
   const before=batches.length;
   const calls=[];
   function attempt(step){
     calls.push([step,data.qc_tracker[0].issue_batch]);
     if(step===failure) throw Error(`simulated ${step} failure`);
   }
   store.appendRows=async()=>attempt('history');
   scheduleReceipt=()=>attempt('receipt');
   const warning=failure==='history'?'Rig history could not be updated':'receipt could not be scheduled';
   await assert.rejects(send({confirmReceipt:item.item_id}),new RegExp(`Assets issued.*${warning}.*ticket=visit`));
   mock.timers.setTime(midnight);
   await expireTickets();
   const {items,events}=batches[before];
   assert.deepEqual(events.map(e=>e.action),['receive','check_out']);
   assert.equal(items[0].status,'with_fo');
   assert.equal(items[0].current_holder,'fo');
   const issued=data.qc_tracker[0];
   assert(issued.issued_at && issued.hand_at && !issued.cancel_at);
   assert.equal(issued.issued_by,'Manager');
   assert.equal(issued.handover_owner,'');
   assert(issued.issue_batch);
   assert.equal(issued.issue_batch,events[1].batch_id);
   assert.deepEqual(calls,[['history',issued.issue_batch],['receipt',issued.issue_batch]]);
   await assert.rejects(send({confirmReceipt:item.item_id}),/already issued/);
   assert.equal(batches.length,before+1);
 }
 mock.timers.setTime(midnight-1);
 data.qc_tracker=[booking];
 data.people[0].role='ifo';
 item.status='in_stock';
 const ifoPage=await SendPage({searchParams:Promise.resolve({qcBooking:'visit'})});
 assert.match(renderToStaticMarkup(ifoPage),/name="recipientRole" value="ifo"/);
 assert.doesNotMatch(renderToStaticMarkup(ifoPage),/maskAndHeadcap/);
 const count=batches.length;
 await assert.rejects(send({recipientRole:'fo'}),/no longer matches/);
 data.people[0].active='false';
 await assert.rejects(send({recipientRole:'ifo'}),/no longer matches/);
 assert.equal(batches.length,count);
 data.people[0].active='true';
 await assert.rejects(send({recipientRole:'ifo'}),/Assets issued/);
 assert.equal(batches[count].items[0].status,'traveling');
 assert.equal(batches[count].items[0].current_holder,booking.fo_id);
 assert(data.qc_tracker[0].issued_at);
 data.people[0].role='fo';
 item.status='pending';
 await trackerFailure(process.argv.includes('--scratch'));
 console.log('QC Send receipt, validation, matching, checkout and redirect passed');
 mock.timers.reset();
 testOpenTab(false);
 testOpenTab(true);
 console.log('QC Send midnight warning, expiry and scan retention passed for open and suspended tabs');
})();
