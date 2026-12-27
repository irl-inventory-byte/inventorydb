// node --import tsx scripts/test-qc-receipt.cjs — real QC action and PDF; no external services.
const assert = require('node:assert/strict');
const stub = (path, exports) => { require.cache[require.resolve(path)] = {exports}; };
const ticket = { booking_id:'visit', issued_at:'2026-12-10T08:00:00Z', issue_batch:'b-issued', fo_id:'fo' };
const event = { batch_id:'b-issued', action:'check_out', item_id:'IC-1', to_id:'fo', to_person:'Officer',
  from_id:'im', from_person:'Desk', hub:'hub', status_after:'with_fo', occurred_at:ticket.issued_at, note:'' };
const data = { qc_tracker:[ticket], people:[{person_id:'fo', name:'Officer', role:'ifo'}],
  users:[{person_id:'fo',role:'ifo',secondary_role:'fo'}], items:[{item_id:'IC-1',item_type:'rig'}] };
const original = structuredClone(data);
const claims = [], rows = [], sends = [];
const store = {
  list: async key => data[key] || [],
  events: async query => { assert.deepEqual(query,{batchIds:['b-issued']}); return [event]; },
  hasAcknowledgment: async id => claims.some(r => r.batch_id === id),
  appendRows: async (key,[claim]) => {
    assert.equal(key,'acknowledgments');
    if (claims.some(r => r.ack_id === claim.ack_id)) throw Error('duplicate claim');
    claims.push(claim);
  },
};
stub('../src/lib/store',{getStore:()=>store});
let user = { role:'im' };
stub('../src/lib/authz',{requireRole:async (...roles)=>{assert.deepEqual(roles.sort(),['admin','im']);return user;}});
stub('../src/app/handover/actions',{siteUrl:async()=>'https://example.test'});
stub('../src/lib/receipt-email-alert',{clearEmailSettingsProblem:async()=>{}});
stub('../src/lib/translate-kannada',{kannadaDetails:async()=>({})});
stub('../src/lib/bag-authorization',{bagAuthorizationFromReceipt:()=>({}),fillBagAuthorization:async()=>Buffer.from('letter')});
const deps = {
  google:()=>({drive:{files:{create:async()=>({data:{id:'file'}})}},sheets:{spreadsheets:{
    get:async()=>({data:{sheets:[{properties:{title:'Receipts'}}]}}),
    values:{get:async({range})=>({data:{values:range.endsWith('A2:A')?rows:[['Batch ID']]}}),
      append:async req=>rows.push(...req.requestBody.values)},
  }}}),
  send:async opts=>{
    assert.ok(opts.acknowledgment?.yesUrl);
    assert.match(opts.extraAttachments[0].filename,/Bag Authorization/);
    sends.push(opts.summary.batchId);
    return {sentTo:['fo@example.test'],missing:[],tab:'people'};
  },
};
const {prepareQcReceipt} = require('../src/lib/receipt-archive');
stub('../src/lib/receipt-archive',{prepareQcReceipt:(...args)=>prepareQcReceipt(...args,deps)});
const {retryIssueReceipt:retry} = require('../src/app/qc-tracker/actions');
(async()=>{
  user.viewOnly=true;
  assert.match((await retry('visit')).message,/View-only/);
  user.viewOnly=false;
  for(const patch of [{issued_at:''},{issue_batch:''},{cancel_at:'yes'},{leave_at:'yes'}]) {
    data.qc_tracker=[{...ticket,...patch}];
    assert.match((await retry('visit')).message,/No eligible/);
  }
  data.qc_tracker=[ticket];
  rows.push(['b-issued']);
  assert.match((await retry('visit')).message,/already recorded/);
  rows.pop();
  assert.equal(sends.length,0);
  const automatic=()=>prepareQcReceipt('b-issued','https://example.test','fo',false,deps);
  await assert.rejects(prepareQcReceipt('b-issued','https://example.test','other',true,deps),/does not match/);
  const [first,second,background]=await Promise.all([retry('visit'),retry('visit'),Promise.resolve().then(()=>Promise.resolve()).then(automatic)]);
  assert.match(first.message,/prepared and emailed/);
  assert.match(second.message,/already recorded/);
  assert.equal(background,'claimed');
  assert.equal(rows.length,1);
  rows.length=0; // Even if Sheets failed after SMTP, don't resend.
  const missing=await retry('visit');
  assert.match(missing.message,/No archive entry yet.*contact an admin/);
  assert.equal(missing.done,false);
  store.hasAcknowledgment=async()=>false; // competing worker missed the first insert
  await assert.rejects(automatic(),/duplicate claim/);
  assert.deepEqual(sends,['b-issued']);
  assert.equal(claims.length,1);
  assert.equal(rows.length,0);
  assert.deepEqual(data,original);
  console.log('QC receipt recovery: authorization, eligibility, archive checks, duplicate clicks and automatic Send passed');
})();
