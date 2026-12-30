// Invoked by test-qc-send with an isolated store and stubbed receipt delivery.
const assert = require('node:assert/strict');
const {swapVersion, returnedSlots, pendingSwaps, replacementSend} = require('../src/lib/qc-swaps');
const {allocationVersion, returnVersion} = require('../src/lib/qc-cycle');
const {returnHistory} = require('../src/lib/qc-return');

module.exports = async (store, send, setRole) => {
  const {saveTicket} = require('../src/app/qc-tracker/actions');
  const now = new Date().toISOString();
  const ids = ['IC-133','IC-134','IC-135'];
  const original = {booking_id:'swap',fo_id:'fo',fo_name:'Officer',hub:'blr',report_at:now,
    reported_at:now,prep_at:now,ready_at:now,hand_at:now,issued_at:now,confirmed_at:now,
    issue_batch:'initial',rigs:'3',rig_ids:ids.join(';')};
  const get = async () => (await store.list('qc_tracker')).find(t=>t.booking_id==='swap');
  const history = () => store.events({itemIds:ids.slice(1)});
  await store.upsert('qc_tracker',[original]);
  await store.upsert('items',ids.map(item_id=>({item_id,item_type:'rig',status:'with_fo',current_holder:'fo',
    current_hub:'blr',last_event_id:`first-${item_id}`})));
  await store.appendRows('events',ids.map(item_id=>({item_id,event_id:`first-${item_id}`,action:'check_out',
    to_id:'fo',batch_id:'initial',hub:'blr',status_after:'with_fo',recorded_at:now,occurred_at:now})));
  const spare=['IC-321','IC-322'];
  await store.upsert('items',spare.map(item_id=>({item_id,item_type:'rig',current_hub:'blr',status:'in_stock'})));
  await store.upsert('qc_checks',spare.map(item_id=>({item_id,qc_status:'pass',recorded_at:now,check_id:`pass-${item_id}`})));
  const action=async (name,fields)=>{
    const fd=new FormData();
    fd.set('id','swap');
    for(const [key,value] of Object.entries(fields)) for(const x of [value].flat()) fd.append(key,x);
    return saveTicket(name,fd);
  };
  const pull=async (...rigs)=>action('pullBack',{returnRig:rigs,physicalReturn:'yes',reason:'Replace rig',
    returnVersion:returnVersion(await get()),from:'qc'});
  const assign=async (previous,rig)=>{
    const row=await get();
    return action('assignReturnedRig',{returned:returnedSlots(row).find(s=>s.id===previous).returned,
      version:swapVersion(row),rig,from:'qc'});
  };
  setRole('qc');
  assert(!(await pull('IC-133')).failed);
  const reserved=await assign('IC-133','321');
  assert(!reserved.failed,reserved.message);
  const partial=await get();
  assert.equal(partial.rig_ids,'IC-134;IC-135');
  assert.deepEqual(pendingSwaps(partial),['IC-321']);
  assert.equal((await store.getItem('IC-133')).status,'with_qc');
  assert.equal((await store.getItem('IC-321')).status,'in_stock');
  setRole('im');
  await assert.rejects(send({qcBooking:'',scanned:'IC-321'}),/reserved/);
  await assert.rejects(action('imStep',{step:'replacement',version:swapVersion(partial)}),/handover\/send.*swap/);
  const handover=await get();
  const review=replacementSend(handover);
  assert.equal(review.rig_ids,'IC-321');
  const page=require('../src/app/handover/send/page').default;
  const html=require('react-dom/server').renderToStaticMarkup(await page({searchParams:Promise.resolve({qcBooking:'swap'})}));
  assert.match(html,/Replacement only · Ticket swap · Officer · IC-321/);
  assert.match(html,/name="recipient" value="fo"/);
  assert.doesNotMatch(html,/IC-134|IC-135/);
  const submit={qcBooking:'swap',scanned:'IC-321',ticketReview:allocationVersion(review)};
  await assert.rejects(send({...submit,recipient:'new-fo'}),/original FO/);
  await assert.rejects(send(submit),/Assets issued to Officer/);
  await assert.rejects(send(submit),/already issued/);
  const issued=await get();
  assert.equal(issued.rig_ids,'IC-321;IC-134;IC-135');
  assert(!issued.confirmed_at);
  assert.equal((await store.getItem('IC-321')).current_holder,'fo');
  assert.equal((await history()).length,2);
  for(const id of ids.slice(1)) assert.equal((await store.getItem(id)).last_event_id,`first-${id}`);
  setRole('qc');
  const mixed=await pull('IC-321','IC-134');
  assert(!mixed.failed,mixed.message);
  assert.equal((await get()).rig_ids,'IC-135');
  const cycles=await returnHistory(store,'swap');
  assert.equal(cycles.find(c=>c.rigs.includes('IC-321')).checkout,issued.issue_batch);
  assert.equal(cycles.find(c=>c.rigs.includes('IC-134')).checkout,'initial');
  assert(!(await assign('IC-134','322')).failed);
  assert(!(await pull('IC-135')).failed);
  assert.deepEqual(pendingSwaps(await get()),['IC-322']);
  for(const item_id of ['IC-133','IC-134']) {
    const item=await store.getItem(item_id);
    await store.upsert('items',[{...item,status:'in_stock',current_holder:''}]);
    await store.upsert('qc_checks',[{check_id:`fresh-${item_id}`,item_id,qc_status:'pass',recorded_at:now}]);
  }
  assert(!(await assign('IC-321','134')).failed);
  assert(!(await assign('IC-135','133')).failed);
  const complete=await get();
  assert.equal(complete.rig_ids,'IC-134;IC-322;IC-133');
  assert(complete.ready_at && !complete.issued_at && !complete.issue_batch);
  assert.equal(returnedSlots(complete).length,0);
  assert.equal((await returnHistory(store,'swap')).length,4);
  console.log('QC partial replacement, IM-only issue, mixed checkouts and return history passed');
};
