// node --import tsx scripts/test-qc-arrival.cjs — isolated bookings, no external writes
const assert = require('node:assert/strict');
const {renderToStaticMarkup: render} = require('react-dom/server');
const {preparationOrder, awaitingRigs} = require('../src/lib/qc-tracker');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
require.extensions['.css'] = m => m.exports = new Proxy({}, {get: (_, key) => key === '__esModule' ? false : key});
const {mock} = require('node:test');
mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-25T12:00:00+05:30')});
const now = Date.now();
const iso = minutes => new Date(now + minutes*60000).toISOString();
const booking = {booking_id:'test',fo_id:'fo',fo_name:'Sample officer', rigs:'1',hub:'blr',report_at:iso(20),created_at:iso(-40),created_by_name:'Ops',note:'Business: Sample store',rig_ids:''};
const data = {people:[{person_id:'fo',name:'Sample officer',role:'fo'}],qc_tracker:[booking,{...booking,booking_id:'two',fo_name:'Scheduled officer',report_at:iso(5)}],hubs:[{hub_id:'blr',name:'Bangalore',city:'Bangalore'}],qc_checks:[{item_id:'IC-1',qc_status:'pass',recorded_at:iso(-60)}],items:[{item_id:'IC-1',item_type:'rig',status:'in_stock',current_hub:'blr'}]};
const store = {
  forTypes:()=>store, list: async key => data[key] || [],
  getItemsByIds:async()=>new Map([['IC-1',data.items[0]]]),
  upsert:async (key,rows)=>{
    assert.equal(key,'qc_tracker');
    for(const row of rows) data.qc_tracker[data.qc_tracker.findIndex(b=>b.booking_id===row.booking_id)]=row;
  },
};
stub('../src/lib/store',{getStore:()=>store});
let account={role:'admin',name:'Desk',email:'first@example.test'};
stub('../src/lib/authz',{requireRole:async (...roles)=>{assert(roles.includes('admin'));if(account.role==='qc' && !roles.includes('qc')) throw Error('denied');return account;}});
stub('../src/app/handover/actions',{});
stub('../src/lib/receipt-archive',{});
stub('next/navigation',{redirect:path=>{throw Error(decodeURIComponent(path.replaceAll('+',' ')));}});
stub('next/cache',{revalidatePath:()=>{}});
stub('../src/app/qc-tracker/RefreshButton',()=>null);
stub('../src/app/FilterForm',({children})=>children);
const {saveTicket,imStep,startPrep,prepareBooking,pullBack}=require('../src/app/qc-tracker/actions');
const page=require('../src/app/qc-tracker/page').default;
const find = (n,name) => Array.isArray(n) ? n.map(m=>find(m,name)).find(Boolean) : n?.type?.name===name ? n : n?.props && find(n.props.children,name);
async function view(view, q='', ticket='', filters={}) {
  const tree = await page({searchParams:Promise.resolve({view,q,ticket,...filters})});
  const part = find(tree, view==='qc'?'QcView':'ImView');
  return render(find(tree,'ReportingAlert'))+render(await part.type(part.props));
}
const form = step => { const fd=new FormData();fd.set('id','test');fd.set('step',step);return fd; };
function checkCollapsed(html, action) {
  const details = html.split('<details class="ticketDetails">').slice(1).map(body => body.split('</div></details>')[0]).find(section => section.includes(action));
  assert(details && details.includes('<summary>Kit, details &amp; actions</summary>'));
  assert.match(html.slice(0, html.indexOf(details)), /IC numbers:|class="rigRow"><strong>IC-1<\/strong>/);
  assert(details.includes('Kit:') && details.includes('Created ') && details.includes(action));
}
(async()=>{
  for (const view of ['qc','im']) {
    const queue = await page({searchParams:Promise.resolve({view})});
    const header = render(queue.props.children[0]);
    const guide = header.match(/<ol class="teamSteps"[^]*?<\/ol>/)?.[0];
    assert(guide);
    assert.deepEqual([...guide.matchAll(/<\/b>([^<]+)<\/li>/g)].map(m=>m[1]),
      view==='qc' ? ['Enter IC numbers','Start preparation'] : ['FO report','Asset handover','Asset issued','FO clear out']);
    assert(!find(queue,'ReassignRig'));
    const reminder=find(queue,'ReportingAlert');
    assert.equal(reminder.props.team,view);
    assert.deepEqual(reminder.props.initial.visits.map(v=>v.name),['Scheduled officer','Sample officer']);
    const review = await page({searchParams:Promise.resolve({view,move:'IC-1'})});
    assert.equal(find(review,'ReassignRig').props.initialRig,'IC-1');
    assert.match(render(review),/Reassign rig/);
    assert(!find(review,'TicketQueue'));
  }
  // Reassignment affects the original visit, not every booking for its FO.
  const savedRows=data.qc_tracker;
  const {allocationVersion}=require("../src/lib/qc-cycle");
  const fresh={...booking,rigs:'2'};
  data.qc_tracker=[fresh];
  const quick=form('');quick.set('from','qc');quick.set('ready','1');quick.set('qcVersion',allocationVersion(fresh));
  quick.set('rig','1');
  assert((await saveTicket('prepareBooking',quick)).failed);
  quick.append('rig','1');assert((await saveTicket('prepareBooking',quick)).failed);
  assert.equal(data.qc_tracker[0],fresh);
  data.qc_tracker=[{...booking}];
  quick.set('rig','1');assert((await saveTicket('prepareBooking',quick)).failed);
  quick.set('qcVersion',allocationVersion(booking));
  const prepared=await saveTicket('prepareBooking',quick);
  assert(!prepared.failed && /are ready/.test(prepared.message));
  const immediate=data.qc_tracker[0];
  assert.equal(immediate.rig_ids,'IC-1');assert(immediate.prep_at && immediate.prep_at===immediate.ready_at && !immediate.issued_at);
  assert((await saveTicket('prepareBooking',quick)).failed);
  assert.match(await view('qc'),/Prepared rigs \(1\)/);
  console.log('QC one-step preparation, missing or duplicate ICs, stale and repeated submit passed');
  const pair={...immediate,rigs:'2',rig_ids:'IC-1;IC-2'};
  data.qc_tracker=[pair];
  for(const team of ['qc','im']) {
    const html=await view(team);
    assert.match(html,/Reassign rig IC-1/);assert.match(html,/Reassign rig IC-2/);
  }
  const release=form('');release.set('allocationVersion',allocationVersion(pair));
  release.set('returnRig','IC-2');release.set('reason','Change allocation');
  assert.match((await saveTicket('pullBack',release)).message,/Still reserved: IC-1/);
  assert.equal(data.qc_tracker[0].rig_ids,'IC-1');assert(!data.qc_tracker[0].ready_at);
  release.set('returnRig','IC-1');assert((await saveTicket('pullBack',release)).failed);
  assert.equal(data.qc_tracker[0].rig_ids,'IC-1');
  console.log('Individual reservation release, stale selection and reassignment links passed');
  const originalVisit={...booking,prep_at:iso(-5),rig_ids:'IC-1',ready_at:iso(-3)};
  // 00:30 IST is still the previous UTC day. Newest date first, earliest hour first.
  data.qc_tracker=[0,840,750].map((minutes,i)=>({...originalVisit,booking_id:`date-${i}`,report_at:iso(minutes)}));
  const preparedSections=(await view('qc')).split('Prepared rigs (')[1];
  const headings=[...preparedSections.matchAll(/<h3 class="hourHeading">([^<]+)/g)].map(m=>m[1]);
  assert.deepEqual(headings.map(h=>h.split(' · ')[0]),['26 Dec 2026','26 Dec 2026','25 Dec 2026']);
  assert.match(headings[0],/12 AM/);
  assert.match(headings[1],/2 AM/);
  data.qc_tracker=['27','29','28'].map(day=>({...originalVisit,booking_id:`day-${day}`,
    report_at:`2026-12-${day}T04:00:00+05:30`}));
  const preparedDates=async filters=>{
    const section=(await view('qc','','',filters)).split('Prepared rigs (')[1];
    return [...section.matchAll(/<h3 class="hourHeading">(\d+ Dec 2026) ·/g)].map(m=>m[1]);
  };
  assert.deepEqual(await preparedDates({}),['29 Dec 2026','28 Dec 2026','27 Dec 2026']);
  assert.deepEqual(await preparedDates({from:'2026-12-27',to:'2026-12-28'}),['28 Dec 2026','27 Dec 2026']);
  console.log('Prepared rigs: newest reporting date first with and without date filters passed');
  const destination={...booking,booking_id:'dest',fo_id:'new',fo_name:'New officer',reported_at:iso(-2),rigs:'2'};
  data.qc_tracker=[originalVisit,destination,{...booking,booking_id:'same-fo',reported_at:iso(-3)}];
  const {reassignRig}=require('../src/app/qc-tracker/actions');
  const alertMove=form('');
  for(const [k,v] of Object.entries({from:'test',to:'dest',view:'qc',rig:'IC-1',confirm:'yes',
    sourceVersion:allocationVersion(originalVisit),targetVersion:allocationVersion(destination)}))alertMove.set(k,v);
  assert.match(await view('qc'),/Reassign rig IC-1/);
  await assert.rejects(reassignRig(alertMove),/reassigned to New officer/);
  assert.equal(data.qc_tracker[1].rig_ids,'IC-1');
  for(const team of ['qc','im'])assert.doesNotMatch(await view(team),/Replacement needed/);
  await assert.rejects(imStep(form('reported')),/reported at/);
  for(const team of ['qc','im']) {
    const shown=await view(team);
    assert.match(shown,/Replacement needed · Sample officer has reported/);
    assert.match(shown,/IC-1 moved to New officer/);
    assert.match(shown,/href="#replacement-test"/);
    assert.equal(shown.match(/>Open ticket</g)?.length,1);
    assert.match(await view(team,'unmatched'),new RegExp(`view=${team}#replacement-test`));
    if(team==='qc')assert.match(shown,/Assign replacement/);
  }
  const waitingVisit=data.qc_tracker[0];
  for(const patch of [{rig_ids:'IC-55'},{cancel_at:now},{leave_at:now},{issued_at:now}]){
    data.qc_tracker[0]={...waitingVisit,...patch};
    for(const team of ['qc','im'])assert.doesNotMatch(await view(team),/Replacement needed/);
  }
  data.qc_tracker=savedRows;
  console.log('QC and IM replacement notices, reporting trigger, exact visit and clearing passed');
  const im = await view('im');
  assert.match(im,/Reporting date \(IST\)/);
  assert.match(im,/Prep team/);
  data.hubs.push({hub_id:'del',name:'Delhi',city:'Delhi'});
  const date = require('../src/lib/time').istDay(now+3*86400000);
  const future = {...booking,booking_id:'future',fo_name:'Delhi officer',hub:'del',report_at:date+'T00:01:00+05:30'};
  data.qc_tracker.push(future,{...future,booking_id:'other',fo_name:'Other officer',hub:'blr'});
  const filtered = await view('im','officer','',{date,team:'IM',loc:'del'});
  assert.match(filtered,/Delhi officer/);
  assert.match(filtered,/aria-haspopup="dialog">Prepare rigs/);
  data.qc_tracker[2]={...future,prep_at:iso(-1),rigs:'3'};
  const imPrep=(await view('im','officer','',{date,team:'IM',loc:'del'})).match(/<dialog[^>]+aria-label="Prepare rigs for Delhi officer"[^]*?<\/dialog>/)?.[0];
  assert.equal(imPrep?.match(/name="rig"/g)?.length,3);
  assert.match(imPrep,/Update IC[^]*Mark ready[^]*Back to ticket/);
  assert.match(filtered,/value="IM" selected/);
  assert.doesNotMatch(filtered,/Other officer|Sample officer/);
  assert.match(await view('im','','',{date,team:'QC'}),/Other officer/);
  assert.match(await view('im','','',{date,team:'QC',loc:'del'}),/No arriving FOs match/);
  assert.doesNotMatch(await view('im','','',{date,team:'IM'}),/Other officer|Sample officer/);
  data.qc_tracker.splice(2);
  data.hubs.pop();
  assert.match(im,/>FO reported<\/button>/);
  assert.doesNotMatch(im,/value="handover"/);
  assert.match(im,/data-ticket-action="imStep"/);
  const [reported, started] = await Promise.all([saveTicket('imStep',form('reported')),saveTicket('startPrep',form(''))]);
  assert(!started.failed && /Preparing/.test(started.message));
  assert(!reported.failed && /priority/.test(reported.message));
  assert((await saveTicket('imStep',form('reported'))).failed);
  assert((await saveTicket('unknown',form(''))).failed);
  const first=data.qc_tracker[0];
  assert(first.reported_at && first.prep_at && awaitingRigs(first));
  assert(preparationOrder({...first,reported_at:iso(-10)},first)<0);
  assert(!awaitingRigs({...first,cancel_at:iso(0)}));
  await assert.rejects(imStep(form('reported')),/Already recorded/);
  await assert.rejects(imStep(form('handover')),/not marked ready/);
  const qc=await view('qc');
  assert(qc.includes(`id="prepare" class="ticketBand queueHeading ongoing">To prepare, reported FOs first (`));
  assert(qc.includes(`<h2 class="queueHeading preparedHeading">Prepared rigs (`));
  // Availability spans cities but excludes reservations, incoming rigs and superseded passes.
  data.hubs.push({hub_id:'pune',name:'Pune',city:'Pune'});
  for (const [id,status,qcStatus] of [[2,'in_stock','repaired'],[3,'pending','pass'],[4,'pending','repaired'],
    [5,'in_stock','fail'],[6,'with_qc','pass'],[7,'in_stock','pass'],[8,'in_stock',null]]) {
    const item_id=`IC-${id}`;
    data.items.push({item_id,item_type:'rig',status,current_hub:'pune'});
    if(qcStatus) data.qc_checks.push({item_id,qc_status:qcStatus,recorded_at:iso(-20)});
  }
  data.qc_checks.push({item_id:'IC-5',qc_status:'pass',recorded_at:iso(-40)});
  data.qc_tracker.push({...booking,booking_id:'reserved',rig_ids:'IC-7',prep_at:iso(-10)});
  const inventory=await view('qc');
  const available=inventory.split('Show available rigs (2)')[1]?.split('</details>')[0];
  const pending=inventory.split('Pending receipt (2)')[1]?.split('</details>')[0];
  assert.deepEqual(available?.match(/IC-\d+/g),['IC-1','IC-2']);
  assert.deepEqual(pending?.match(/IC-\d+/g),['IC-3','IC-4']);
  assert(inventory.split("<b>Pune</b>")[1].split("</tr>")[0].endsWith("<td>1</td>"));
  data.hubs.pop();data.items.length=1;data.qc_checks.length=1;data.qc_tracker.pop();
  const prepPopup=qc.match(/<dialog[^>]+aria-label="Prepare rigs for Sample officer"[^]*?<\/dialog>/)?.[0];
  assert.match(prepPopup,/IC number 1[^]*IC-[^]*Cancel[^]*Start preparation/);
  assert.doesNotMatch(prepPopup,/Sample store|Bangalore|Kit:|Update IC|Mark ready|Back to ticket/);
  assert.equal(prepPopup.match(/<button/g).length,2);
  assert.equal(prepPopup.match(/name="rig"/g).length,1);
  assert.match(qc,/Continue preparation/);
  checkCollapsed(qc,'Continue preparation');
  const order = ['Rigs in stock','Rigs by city','Show available rigs','To prepare, reported FOs first'].map(label => qc.indexOf(label));
  assert(order.every((index,i) => index >= 0 && (!i || index > order[i-1])));
  assert.doesNotMatch(im,/Show available rigs/);
  assert.match(qc,/FO reported — make rigs ready/);
  assert.match(qc,/#1 Sample officer/);
  const scheduled = (id, stamp) => ({...booking,booking_id:id,fo_name:id,report_at:stamp});
  data.qc_tracker.push(
    scheduled('Tomorrow','2026-12-26T12:10:00+05:30'),
    scheduled('Later','2026-12-25T13:00:00+05:30'),
    scheduled('Same hour','2026-12-25T07:29:00Z'),
    scheduled('Midnight','2026-12-25T23:59:00+05:30'),
    {...scheduled('First arrival',iso(90)),reported_at:iso(-5)}
  );
  const grouped=await view('qc');
  const sequence=['FOs already reported · longest wait first (2)','#1 First arrival','#2 Sample officer',
    '25 Dec 2026 · 12 PM–1 PM IST (2)','#3 Scheduled officer','#4 Same hour','1 PM–2 PM IST (1)',
    '#5 Later','11 PM–12 AM IST (1)','#6 Midnight','26 Dec 2026 · 12 PM–1 PM IST (1)','#7 Tomorrow'];
  let cursor=-1;
  for(const text of sequence) {
    cursor=grouped.indexOf(text,cursor+1);
    assert(cursor>=0,`Missing or out of order: ${text}`);
  }
  data.qc_tracker.splice(2);
  assert.match(await view('qc','scheduled'),/Clear filters and view/);
  assert.match(qc,/>IC-<\/span><input[^>]*inputMode="numeric"/i);
  const ready=form('');ready.set('ready','0');ready.set('rig','IC-D1');
  await assert.rejects(prepareBooking(ready),/only digits/);
  assert.match(qc,/data-ticket-action="prepareBooking"/);
  const invalid = await saveTicket('prepareBooking',ready);
  assert(invalid.failed && /only digits/.test(invalid.message));
  ready.set('rig','1');
  const saved = await saveTicket('prepareBooking',ready);
  assert(!saved.failed && /Rig IDs saved/.test(saved.message));
  assert.equal(data.qc_tracker[0].rig_ids,'IC-1');
  assert.match(await view('qc'),/name="rig" value="1"/);
  data.qc_tracker[0].fo_phone='9876543210';
  for (const query of ['ic-1','1','SAMPLE','9876543210']) {
    const result=await view('qc',query,'',{city:'Bangalore',from:'2026-12-25',to:'2026-12-25'});
    assert.match(result,/To prepare, reported FOs first \(1\)/);
    assert.match(result,/name="rig" value="1"/);
    assert.doesNotMatch(result,/Scheduled officer/);
  }
  for (const filters of [{city:'Delhi'},{from:'2026-12-26'}]) {
    assert.doesNotMatch(await view('qc','IC-1','',filters),/name="rig" value="1"/);
  }
  ready.set('ready','1');
  const marked = await saveTicket('prepareBooking',ready);
  assert(!marked.failed && /rigs are ready/.test(marked.message));
  assert.doesNotMatch(await view('qc'),/aria-label="Prepare rigs for Sample officer"/);
  assert.equal(data.qc_tracker[0].reported_at,first.reported_at);
  assert.doesNotMatch(await view('qc'),/FO reported — make rigs ready/);
  assert.match(await view('qc','IC-1'),/Prepared rigs \(1\)/);
  assert.match(await view('qc','IC-999'),/Prepared rigs \(0\)/);
  assert.match(await view('im'),/value="handover"/);
  const imReady=await view('im');
  checkCollapsed(imReady,'Assets handover');
  checkCollapsed(await view('qc'),'Change rig allocation');
  assert.match(await view('qc'),/aria-label="Pull back IC-1"/);
  const original=data.qc_tracker[0];
  const replace=form('');
  for(const [key,value] of Object.entries({replace:'1',previous:original.rig_ids,foId:original.fo_id,readyAt:original.ready_at,reason:'Reconciled and passed QC',rig:'2'})) replace.set(key,value);
  const replacement={...data.items[0],item_id:'IC-2'};
  store.getItemsByIds=async()=>new Map([['IC-1',data.items[0]],['IC-2',replacement]]);
  await assert.rejects(prepareBooking(replace),/not QC passed/);
  assert.equal(data.qc_tracker[0],original);
  data.qc_checks.push({item_id:'IC-2',qc_status:'pass',recorded_at:iso(-1)});
  data.qc_tracker.push({...original,booking_id:'other',fo_id:'other',rig_ids:'IC-2',ready_at:iso(-15)});
  await assert.rejects(prepareBooking(replace),/already set aside/);
  data.qc_checks.push({item_id:'IC-2',qc_status:'qc_pending',recorded_at:iso(-5)});
  assert.match(await view('qc'),/QC changed for IC-2/);
  assert.match(await view('im'),/QC changed for IC-2/);
  await assert.rejects(prepareBooking(replace),/rigs are ready/);
  const changed=data.qc_tracker[0];
  assert.equal(changed.rig_ids,'IC-2');
  assert.equal(changed.reported_at,original.reported_at);
  assert.equal(changed.fo_id,original.fo_id);
  assert.match(changed.edit_reason,/IC-1 → IC-2/);
  await assert.rejects(prepareBooking(replace),/allocation changed/);
  data.qc_tracker.pop();
  data.qc_tracker[0]=original;
  assert(imReady.indexOf('Sample officer') < imReady.indexOf('Scheduled officer'));
  assert.match(imReady,/Priority · FO reported/);
  data.people[0].name='Updated officer';
  assert.match(await view('im'),/Confirm recipient/);
  await assert.rejects(imStep(form('handover')),/Verify the recipient/);
  assert(!data.qc_tracker[0].handover_owner);
  const verify=form('verifyRecipient');
  verify.set('previousFo','fo');verify.set('currentName','Updated officer');verify.set('fo','other');
  await assert.rejects(imStep(verify),/unavailable/);
  verify.set('fo','fo');
  data.people[0].active='false';
  await assert.rejects(imStep(verify),/current active/);
  assert.match(await view('im'),/Ask an admin to check Manage people/);
  assert.match(await view('im'),/Choose a different recipient/);
  await assert.rejects(imStep(form('correctRecipient')),/handover\/send\?qcBooking=test/);
  assert.equal(data.qc_tracker[0].fo_id,original.fo_id);
  assert(!data.qc_tracker[0].issued_at);
  data.qc_tracker[0]=original;
  data.people[0].active='true';
  await assert.rejects(imStep(verify),/Recipient verified/);
  assert.equal(data.qc_tracker[0].fo_name,'Updated officer');
  assert.equal(data.qc_tracker[0].rig_ids,original.rig_ids);
  assert.match(await view('im'),/value="handover"/);
  data.people[0].name=original.fo_name;
  data.qc_tracker[0]=original;
  await assert.rejects(saveTicket('imStep',form('handover')),/handover\/send\?qcBooking=test/);
  const startedAt=data.qc_tracker[0].hand_at;
  assert(startedAt && !data.qc_tracker[0].issued_at);
  mock.timers.setTime(now+35000);
  await assert.rejects(imStep(form('handover')),/handover\/send\?qcBooking=test/);
  const held=data.qc_tracker[0];
  assert.equal(held.hand_at,startedAt);
  mock.timers.setTime(now);
  assert.equal(held.handover_owner,account.email);
  assert.match(await view('im'),/Resume handover/);
  account={role:'im',email:'second@example.test',name:'Desk'};
  await assert.rejects(imStep(form('handover')),/Only that person/);
  await assert.rejects(imStep(form('release')),/Only the assigned IM/);
  assert.match(await view('im'),/Only that person/);
  assert.equal(data.qc_tracker[0],held);
  account={role:'im',email:'first@example.test',name:'Desk'};
  await assert.rejects(imStep(form('release')),/Handover released/);
  assert(!data.qc_tracker[0].handover_owner && !data.qc_tracker[0].issued_at && !data.qc_tracker[0].hand_at);
  data.qc_tracker[0]={...held,issued_at:iso(0),hand_at:iso(0),issued_by:'Desk',handover_owner:''};
  const result=await view('im','','test');
  for (const [id,tone] of [['queue','ongoing'],['clear-out','clearOut'],['completed','completed']]) {
    assert(result.includes(`id="im-${id}" class="ticketBand queueHeading ${tone}"`));
  }
  assert.match(result,/id="im-test"[^>]*class="tk qcCard clearOut/);
  const inClearOut = html => {
    const [before, after] = html.split('id="im-clear-out"');
    assert.doesNotMatch(before, /id="im-test"/);
    assert.match(after.split('id="im-completed"')[0], /FO clear out \(1\)[^]*id="im-test"/);
    assert.equal(html.match(/id="im-test"/g).length,1);
  };
  inClearOut(result);
  const dialog=result.match(/<dialog[\s\S]*?<\/dialog>/)?.[0];
  assert.match(dialog,/Sample officer/); assert.match(dialog,/IC-1/); assert.match(dialog,/FO clear out/);
  assert.doesNotMatch(dialog,/Scheduled officer|Retry receipt preparation/);
  data.qc_tracker[0].issue_batch='b-test';
  account.role='qc';assert.match(await view('qc'),/Return selected rigs to QC/);account.role='im';
  const issued=await view('im','','test',{ok:'The receipt could not be scheduled.'});
  assert.match(issued,/<dialog[^]*receipt could not be scheduled[^]*FO clear out[^]*<\/dialog>/);
  assert.doesNotMatch(issued,/Retry receipt preparation|If scheduling failed/);
  assert.doesNotMatch(await view('im'),/Retry receipt preparation|If scheduling failed/);
  assert.match(issued,/value="confirm_handover"[^]*>Assets handover<\/button>[^]*disabled="">FO clear out/);
  const confirm = form('confirm_handover');
  confirm.set('issuedAt',data.qc_tracker[0].issued_at);
  confirm.set('foId',held.fo_id);
  confirm.set('batch','b-test');
  const issuedTicket = data.qc_tracker[0];
  for(const role of ['ic','qc','im']) {
    account.role=role;
    const exit=form('exit');
    exit.set('from',role==='ic'?'ops':role);
    if(role==='qc') { await assert.rejects(saveTicket('imStep',exit),/denied/); continue; }
    assert.match((await saveTicket('imStep',exit)).message,/must confirm assets handover/);
    if(role!=='im') assert((await saveTicket('imStep',confirm)).failed);
    assert.equal(data.qc_tracker[0],issuedTicket);
  }
  confirm.set('batch','other-batch');
  assert((await saveTicket('imStep',confirm)).failed);
  confirm.set('batch','b-test');
  account.viewOnly=true;
  assert((await saveTicket('imStep',confirm)).failed);
  assert.doesNotMatch(await view('im','','test'),/value="confirm_handover"/);
  assert.doesNotMatch(await view('im','','test'),/Retry receipt preparation/);
  account.viewOnly=false;
  const attempts=await Promise.all([saveTicket('imStep',confirm),saveTicket('imStep',confirm)]);
  assert.equal(attempts.filter(a=>!a.failed).length,1);
  const confirmed=data.qc_tracker[0];
  assert(confirmed.confirmed_at && confirmed.confirmed_by==='Desk');
  for(const key of ['hand_at','issued_at','issue_batch','rig_ids','fo_id','exit_at']) assert.equal(confirmed[key],issuedTicket[key]);
  inClearOut(await view('im'));
  const updatedDialog=(await view('im','','test')).match(/<dialog[\s\S]*?<\/dialog>/)?.[0];
  assert.match(updatedDialog,/Assets handover confirmed: <b>Desk<\/b>[^]*value="exit"/);
  assert.doesNotMatch(updatedDialog,/value="confirm_handover"/);
  account.role='qc';
  const preparedQc=await view('qc');
  assert.match(preparedQc,/Sample officer/);
  assert.match(preparedQc,/<input (?=[^>]*required)[^>]*name="physicalReturn"/);
  const pull = form('return');pull.set('physicalReturn','yes');pull.set('reason','Replace rig');
  pull.set('returnVersion',require('../src/lib/qc-cycle').returnVersion(confirmed));
  assert.doesNotMatch(preparedQc,/value="exit"|>FO clear out<\/button>/);
  for(const from of ['qc','im','ops']) {
    const exit=form('exit');exit.set('from',from);
    await assert.rejects(saveTicket('imStep',exit),/denied/);
    assert(!data.qc_tracker[0].exit_at);
  }
  account.role='im';
  assert(!(await saveTicket('imStep',form('exit'))).failed);
  assert(data.qc_tracker[0].exit_at);
  account.role='qc';
  assert.match(preparedQc,/tk qcCard ongoing[^]*>Ongoing<[^]*aria-label="Pull back IC-1"/);
  const clearedQc=await view('qc');
  assert.match(clearedQc,/tk qcCard completed[^]*>Completed</);
  assert.doesNotMatch(clearedQc,/Return selected rigs to QC|aria-label="Pull back IC-1"/);
  assert.match((await saveTicket('pullBack',pull)).message,/closed/);
  account.role='im';
  assert.match(await view('im'),/id="im-clear-out"[^]*FO clear out \(0\)[^]*id="im-completed"[^]*id="im-test"/);
  assert((await saveTicket('imStep',confirm)).failed);
  assert.doesNotMatch(await view('im','','two'),/<dialog/);
  data.qc_tracker[0]=held;
  account={role:'admin',name:'Desk',email:'first@example.test'};
  const cancel=form('');
  const opsHtml=async(filters={})=>{
    const tree=await page({searchParams:Promise.resolve({view:'ops',...filters})});
    const part=find(tree,'OpsView');
    const {BookingClock}=require('../src/app/qc-tracker/BookingClock');
    return render(require('react').createElement(BookingClock,{initialNow:now},await part.type(part.props)));
  };
  const completedTicket={...confirmed,exit_at:iso(0)};
  const savedBookings=data.qc_tracker;
  data.qc_tracker=[{...confirmed, hand_at:iso(-12), issued_at:iso(-7), confirmed_at:iso(-2)}];
  const timeline=await opsHtml();
  const stages=[...timeline.matchAll(/class="stepLabel">([^<]+)<\/span><span class="stepTime">([^]*?)<\/span>/g)];
  assert.deepEqual(stages.map(s=>s[1]),['Booked','QC prepare','Ready','FO reported','Asset handover - start','Asset issue','Asset handover - complete','Clear out']);
  assert.match(stages[4][2],/11:48:00/);
  assert.match(stages[5][2],/11:53:00/);
  assert.match(stages[6][2],/11:58:00/);
  data.qc_tracker=[held];
  assert.match(await opsHtml(),/Asset issue<\/span><span class="stepTime">—/);
  account.role='ic';
  data.qc_tracker=[{...booking}];
  assert.match(await opsHtml(),/<summary>Edit<\/summary>/);
  const staleEdit=form('');
  for(const state of [{prep_at:iso(-1)},{rig_ids:'IC-1'},{ready_at:iso(-1)}]) {
    data.qc_tracker=[{...booking,...state}];
    const locked=await opsHtml();
    assert.doesNotMatch(locked,/<summary>Edit<\/summary>/);
    assert.match(locked,/Cancel booking/);
    await assert.rejects(require('../src/app/qc-tracker/actions').editBooking(staleEdit),/Preparation has started/);
    assert.deepEqual(data.qc_tracker,[{...booking,...state}]);
  }
  data.qc_tracker=[{...booking,rigs:'0',ready_at:iso(-1)}];
  assert.match(await opsHtml(),/<summary>Edit<\/summary>/);
  account.role='admin';
  data.qc_tracker=[{...booking,prep_at:iso(-1)}];
  assert.match(await opsHtml(),/<summary>Edit<\/summary>/);
  data.qc_tracker=[
    {...booking,fo_name:'Tomorrow booking',report_at:iso(1440)},
    {...confirmed,booking_id:'older',fo_name:'Awaiting clear out',report_at:iso(-14400)},
    {...booking,booking_id:'expired',fo_name:'Expired',report_at:iso(-1440)},
    {...completedTicket,booking_id:'done',fo_name:'Finished',report_at:iso(-1440)},
    {...booking,booking_id:'leave',leave_at:iso(0),report_at:iso(-1440)},
    {...booking,booking_id:'cancel',cancel_at:iso(0)},
  ];
  const overview=await opsHtml();
  assert(overview.includes('<b>2</b><span>Active bookings') && overview.includes('<b>0</b><span>Reporting today'));
  assert(overview.includes('Awaiting clear out'));
  assert.match(overview,/ticketBand ongoing">Ongoing tickets \(2\)/);
  assert.equal(overview.match(/class="ticket ongoing"/g)?.length,2);
  assert.match(overview,/ticketBand completed">Tickets completed[^]*class="ticket completed"/);
  assert.equal(overview.match(/class="ticket closedOther"/g)?.length,2);
  const pipeline=await opsHtml({booked:'active'});
  assert(pipeline.includes('Tomorrow booking') && pipeline.includes('Awaiting clear out'));
  assert(!pipeline.includes('Tickets completed') && !pipeline.includes('No active bookings'));
  const todayView=await opsHtml({booked:'today',date:'2026-12-25'});
  assert(todayView.includes('View all active bookings (2)'));
  const chooser=await page({searchParams:Promise.resolve({})});
  assert.equal(chooser.props.counts.ops,2);
  data.qc_tracker=savedBookings;
  data.qc_tracker[0]=completedTicket;
  const adminOps=await opsHtml();
  assert.match(adminOps,/Tickets completed[^]*Cancel ticket/);
  assert.doesNotMatch(adminOps,/Stock warning:|free right now/);
  assert.match(await view('im'),/Cancel ticket/);
  assert.match(await view('qc'),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',cancel)).failed);
  cancel.set('reason_pick','Wrong booking');
  account.role='ic';
  assert.doesNotMatch(await opsHtml(),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',cancel)).failed);
  account.role='im';assert((await saveTicket('imCancel',cancel)).failed);
  account.role='admin';account.viewOnly=true;
  assert.doesNotMatch(await opsHtml(),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',cancel)).failed);
  account.viewOnly=false;
  for(const b of [booking,first,held,issuedTicket,confirmed,completedTicket,{...booking,leave_at:iso(0)}]) {
    data.qc_tracker[0]=b;
    assert(!(await saveTicket('cancelBooking',cancel)).failed);
    const saved=data.qc_tracker[0];
    assert(saved.cancel_at && saved.cancel_by==='Desk' && saved.cancel_reason==='Wrong booking');
    for(const k of ['rig_ids','issued_at','issue_batch','confirmed_at','exit_at']) assert.equal(saved[k],b[k]);
    assert((await saveTicket('cancelBooking',cancel)).failed);
    assert.equal(data.qc_tracker[0],saved);
  }
  data.qc_tracker[0]=completedTicket;
  cancel.set('ids','test');
  await assert.rejects(require('../src/app/qc-tracker/actions').cancelSelected(cancel),/Cancelled 1 booking/);
  assert(data.qc_tracker[0].cancel_at && data.qc_tracker[0].exit_at);
  data.qc_tracker[0]=held;
  console.log('Admin cancellations, permissions, history and Ops controls passed');
  const {currentTicket,EXPIRY_REASON}=require('../src/lib/qc-cycle');
  const midnight='2026-12-26T00:00:00+05:30';
  const cutoff=Date.parse(midnight);
  const past={...held,created_at:'2026-12-24T10:00:00+05:30',report_at:'2026-12-25T09:00:00+05:30',hand_at:iso(-20)};
  for(const ticket of [past, {...past,ready_at:''}, {...past,reported_at:''}, booking,
    {...booking,report_at:'2026-12-24T18:30:00Z'}, {...booking,report_at:'2026-12-25T23:59:59+05:30'}]) {
    assert(!currentTicket(ticket,cutoff-1).cancel_at);
    assert.equal(currentTicket(ticket,cutoff).cancel_at,midnight);
  }
  for(const field of ['issued_at','issue_batch','exit_at','leave_at','cancel_at','report_at']) {
    const protectedRow={...held,[field]:field==='report_at'?midnight:iso(-10)};
    assert.deepEqual(currentTicket(protectedRow,cutoff),protectedRow);
  }
  const legacy={...booking,booking_id:'legacy',fo_name:'Earlier officer',report_at:iso(-2880),cancel_at:iso(-1440),cancel_by:'System',
    cancel_reason:'Auto-cancelled: unissued 24 hours after scheduled reporting'};
  const next={...booking,booking_id:'next',fo_id:'next',fo_name:'New officer',report_at:midnight,prep_at:midnight};
  data.qc_tracker=[past,legacy,next];
  const stock=structuredClone([data.items,data.qc_checks]);
  const {expireTickets}=require('../src/lib/qc-expiry');
  mock.timers.setTime(cutoff-1);
  await expireTickets();
  assert.equal(data.qc_tracker[0],past);
  mock.timers.setTime(cutoff);
  // Queues and allocations must not wait for the persistence sweep.
  for(const team of ['qc','im']) assert.doesNotMatch(await view(team),/Sample officer/);
  const stale=form('');stale.set('reason','Old form');
  await assert.rejects(pullBack(stale),/closed/);
  await assert.rejects(imStep(form('handover')),/cancelled/);
  ready.set('id','next');
  await assert.rejects(prepareBooking(ready),/rigs are ready/);
  assert.equal(data.qc_tracker[2].rig_ids,'IC-1');
  assert.equal(data.qc_tracker[2].fo_id,'next');
  mock.timers.setTime(cutoff+3600000);
  await expireTickets();
  assert.equal(data.qc_tracker[0].cancel_at,midnight);
  assert(!data.qc_tracker[0].hand_at && !data.qc_tracker[0].handover_owner);
  assert.equal(data.qc_tracker[1],legacy);
  assert.deepEqual([data.items,data.qc_checks],stock);
  assert.equal(data.qc_tracker[0].cancel_reason,EXPIRY_REASON);
  assert.equal(data.qc_tracker[0].cancel_by,'System');
  assert.equal(data.qc_tracker[0].rig_ids,past.rig_ids);
  assert.equal(data.qc_tracker[0].booking_id,past.booking_id);
  for(const view of ['im','qc']) {
    const tree=await page({searchParams:Promise.resolve({view})});
    const archiveLink=n=>Array.isArray(n)?n.some(archiveLink):n?.props?.href==='/qc-tracker?view=records&archive=auto'||!!(n?.props && archiveLink(n.props.children));
    assert(archiveLink(tree));
  }
  assert.doesNotMatch(await view('im'),/Sample officer/);
  assert.doesNotMatch(await view('qc'),/Sample officer/);
  const records=async archive=>{
    const tree=await page({searchParams:Promise.resolve({view:'records',archive})});
    const part=find(tree,'RecordsView');return render(part.type(part.props));
  };
  assert.match(await records('auto'),/Sample officer/);
  const archived=await records('auto');
  assert(archived.includes(EXPIRY_REASON) && archived.includes(legacy.cancel_reason));
  assert.match(archived,/Auto-cancelled [(]2[)]/);
  const {GET}=require('../src/app/api/qc-tracker/route');
  const {readXlsx}=require('../src/lib/xlsx-read');
  async function exported(archive) {
    const response=await GET(new Request(`https://example.test/api/qc-tracker?archive=${archive}`));
    return readXlsx(Buffer.from(await response.arrayBuffer())).find(sheet=>sheet.name==='Bookings').values;
  }
  const [header,...rows]=await exported('auto');
  assert.equal(rows.length,2);
  for(const row of rows) {
    const expected=row[0]==='legacy'?legacy:data.qc_tracker[0];
    assert.equal(Date.parse(row[header.indexOf('Cancelled at')]),Date.parse(expected.cancel_at));
    for(const [label,value] of [['FO',expected.fo_name],['Rig IDs',expected.rig_ids],['Cancel reason',expected.cancel_reason]])
      assert.equal(row[header.indexOf(label)],value);
  }
  assert.deepEqual((await exported('regular')).slice(1).map(row=>row[0]),['next']);
  assert.match(await records('auto'),/IC-1/);
  assert.doesNotMatch(await records(''),/Sample officer/);
  console.log('Early arrival, concurrent prep, priority, filters, readiness and handover passed');
})();
