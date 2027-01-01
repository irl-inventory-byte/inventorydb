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
  getEventsByIds:async ids=>ids.filter(id=>id==='e-pull').map(event_id=>({event_id,action:'receive',status_after:'in_stock'})),
  upsert:async (key,rows)=>{
    assert.equal(key,'qc_tracker');
    for(const row of rows) data.qc_tracker[data.qc_tracker.findIndex(b=>b.booking_id===row.booking_id)]=row;
  },
};
stub('../src/lib/store',{getStore:()=>store});
let account={role:'admin',name:'Desk',email:'first@example.test'};
stub('../src/lib/authz',{requireRole:async (...roles)=>{assert(roles.includes('admin'));if(!roles.includes(account.role)) throw Error('denied');return account;}});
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
      view==='qc' ? ['Start preparing','Mark ready'] : ['FO report','Asset handover','Asset issued','FO clear out']);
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
  // Analytics: a cancelled clear-out isn't a completed cycle. Two late flags on
  // one visit count once, but different tickets for the same FO remain distinct.
  const cleared={...booking,report_at:iso(-60),reported_at:iso(-44),issued_at:iso(-36),exit_at:iso(-25),late_booking:'yes'};
  data.qc_tracker=[
    cleared,
    {...cleared,booking_id:'cancelled',cancel_at:iso(-5)},
    {...cleared,booking_id:'late-fo',late_booking:'',rigs:'3'},
    {...cleared,booking_id:'late-booking',reported_at:iso(-45)},
    {...booking,booking_id:'absent',report_at:iso(-181)},
    {...cleared,booking_id:'outside',report_at:iso(-1440)},
  ];
  const analytics=find(await page({searchParams:Promise.resolve({view:'analytics',from:'2026-12-25',to:'2026-12-25'})}),'AnalyticsView');
  const summary=render(analytics);
  assert.match(summary,/<strong>5 tickets<\/strong><span>By scheduled FO reporting date/);
  assert.match(summary,/<th>Rigs<\/th><th>Late rigs<\/th><th>Late rate<\/th>/);
  assert.match(summary,/<td>Ops<\/td><td>6<\/td><td>4<\/td><td><span[^>]*>67%<\/span>/);
  const tiles = [...summary.matchAll(/class="label">.*?<\/svg>([^<]+)<span class="view">View<\/span><\/span><span class="value"><b>(\d+)<\/b><strong>([^<]+)<\/strong>/g)];
  assert.deepEqual(tiles.map(m=>m.slice(1)),[['Completed','3','60.0%'],['No-shows','1','20.0%'],['Cancelled','1','20.0%'],['Late tickets','3','75.0%']]);
  assert.match(summary,/Late bookings<\/dt><dd>2<small[^>]*>66.7%/);
  assert.match(summary,/FO arrivals over 15 min late<\/dt><dd>2<small[^>]*>66.7%/);
  assert.match(summary,/Both late<\/dt><dd>1<small[^>]*>33.3%/);
  {
    const {GET}=require('../src/app/api/qc-tracker/analytics/route');
    const {readXlsx}=require('../src/lib/xlsx-read');
    const download=async filters=>{
      const tree=await page({searchParams:Promise.resolve({view:'analytics',...filters})});
      const report=find(tree,'AnalyticsView');
      const link=find(report.type(report.props),'DownloadExcel');
      assert.equal(link.props.label,'Download Excel');
      assert.match(link.props.href,/^\/api\/qc-tracker\/analytics\?/);
      const url=new URL(link.props.href,'https://example.test');
      for(const [key,value] of Object.entries(filters)) assert.equal(url.searchParams.get(key),value);
      const response=await GET(new Request(url));
      assert.equal(response.status,200);
      assert.match(response.headers.get('Content-Type'),/spreadsheetml/);
      assert.match(response.headers.get('Cache-Control'),/no-store/);
      assert.match(response.headers.get('Content-Disposition'),/QC-Analytics-[0-9-]+-to-[0-9-]+\.xlsx/);
      const sheets=readXlsx(Buffer.from(await response.arrayBuffer()));
      return Object.fromEntries(sheets.map(s=>[s.name,s.values.slice(1)]));
    };
    const dates={from:'2026-12-25',to:'2026-12-25'};
    const file=await download(dates);
    const totals=Object.fromEntries(file['Ticket summary']);
    for(const [key,n] of Object.entries({'Total tickets':5,Completed:3,'No-shows':1,Cancelled:1,
      'Late tickets':3,'Late bookings':2,'FO arrivals over 15 min late':2,'Both late':1})) {
      assert.equal(Number(totals[key]),n,key);
    }
    assert.equal(file.Bookings.length,5);
    assert.equal((await download({})).Bookings.length,5);
    assert.deepEqual(file['City performance'][0].slice(0,5).map(String),['1','Bangalore','3','5','60']);
    assert.deepEqual(file['Ticket summary'].find(r=>r[0]==='Late tickets').slice(1,4).map(Number),[3,4,75]);
    assert.equal(file['Late FOs'].length,3);
    assert.equal(file['By day'][0][0],'2026-12-25');
    const original=data.qc_tracker;
    const sample={...cleared,fo_phone:'555833',created_by_name:'Ops A & B',fo_name:'=Sample & <Name>'};
    data.qc_tracker=[...Array.from({length:302},(_,i)=>({...sample,booking_id:`included-${i}`})),
      {...sample,hub:'other'},{...sample,created_by_name:'Ops A & B2'},{...sample,fo_phone:'555000'},
      {...sample,report_at:iso(-1440)}];
    const filtered=await download({...dates,hub:'blr',ops:sample.created_by_name,fo:'5833',team:'FO'});
    assert.equal(filtered.Bookings.length,302);
    assert.equal(filtered.Bookings[0][6],sample.fo_name);
    assert.equal(filtered['Late FOs'].length,302);
    assert.equal(filtered['Process violations'].length,302);
    assert(filtered['Process violations'].every(row=>row[1]==='FO'));
    assert.equal((await download({...dates,fo:'unmatched'})).Bookings.length,0);
    data.qc_tracker=original;
    for(const query of ['from=2026-02-30','team=invalid','from=2026-12-28&to=2026-12-25']){
      assert.equal((await GET(new Request('https://example.test/api/qc-tracker/analytics?'+query))).status,400);
    }
    const role=account.role;
    account.role='rsm';
    await assert.rejects(GET(new Request('https://example.test/api/qc-tracker/analytics')),/denied/);
    account.role=role;
    console.log('Analytics Excel: displayed totals, exact applied filters, all rows, empty export and access checks passed');
  }
  {
    const foSummary=async(filters={})=>render(find(await page({searchParams:Promise.resolve({
      view:'fo',...filters
    })}),'FoAnalyticsView'));
    const {GET:foExcel}=require('../src/app/api/qc-tracker/fo/route');
    const downloadVisits=async(filters={})=>{
      const view=find(await page({searchParams:Promise.resolve({view:'fo',...filters})}),'FoAnalyticsView');
      const link=find(view.type(view.props),'DownloadExcel');
      assert.equal(link.props.label,'Download Excel');
      const url=new URL(link.props.href,'https://example.test');
      assert.equal(url.pathname,'/api/qc-tracker/fo');
      const res=await foExcel(new Request(url));
      assert.equal(res.status,200);
      assert.match(res.headers.get('Content-Type'),/spreadsheetml/);
      assert.match(res.headers.get('Cache-Control'),/no-store/);
      assert.equal(res.headers.get('Content-Disposition'),
        `attachment; filename="FO-Analytics-${url.searchParams.get('from')}-to-${url.searchParams.get('to')}.xlsx"`);
      const sheets=require('../src/lib/xlsx-read').readXlsx(Buffer.from(await res.arrayBuffer()));
      const [header,...visits]=sheets.find(s=>s.name==='FO visits').values;
      const summary=Object.fromEntries(sheets.find(s=>s.name==='Summary').values.slice(1));
      assert.equal(Number(summary['Matching visits']),visits.length);
      return {header,visits,summary};
    };
    // One person has both reported and missed visits. A second FO shares
    // the same display name. Cancelled, future and out-of-range IDs don't count.
    data.qc_tracker=[
      {...cleared,fo_phone:'+91 90000 00001'},
      {...cleared,booking_id:'missed',reported_at:'',exit_at:''},
      {...cleared,booking_id:'other',fo_id:'second',created_by_name:'Other ops'},
      {...cleared,booking_id:'legacy',fo_id:'',fo_phone:'9000000001'},
      {...cleared,booking_id:'future',fo_id:'third',reported_at:'',report_at:iso(60)},
      {...cleared,booking_id:'cancelled',fo_id:'fourth',cancel_at:iso(-5)},
      {...cleared,booking_id:'old',fo_id:'fifth',report_at:iso(-1440),reported_at:iso(-1439)},
    ];
    const totals=await foSummary();
    const repeated=await downloadVisits({status:'repeat'});
    assert.deepEqual(repeated.visits.map(r=>r[0]),['test','missed','legacy']);
    assert.equal(Number(repeated.summary['Matching unique FOs']),1);
    assert.equal(Number(repeated.summary['Total unique FOs']),2);
    assert.equal(Number(repeated.summary['Total visits']),4);
    assert.equal((await downloadVisits({status:'absent'})).visits.length,0);
    const selected={q:'Sample',ops:'Other ops',hub:'blr',tfrom:'11:00',tto:'11:00',status:'reported'};
    assert.deepEqual((await downloadVisits(selected)).visits.map(r=>r[0]),['other']);
    for(const filter of [{tfrom:'11:01',tto:''},{tto:'10:59',tfrom:''},{hub:'missing'},{q:'unmatched'}])
      assert.equal((await downloadVisits({...selected,...filter})).visits.length,0);
    for(const invalid of ['status=invalid','tto=26:00','tfrom=20:60','q=%00','ops='+('x'.repeat(257))])
      assert.equal((await foExcel(new Request('https://example.test/api/qc-tracker/fo?from=2026-12-25&to=2026-12-25&'+invalid))).status,400);
    assert.equal((await foExcel(new Request('https://example.test/api/qc-tracker/fo?from=2026-02-30&to=2026-12-25'))).status,400);
    for(const key of ['from','to'])assert.match(totals,new RegExp(`name="${key}"[^>]+value="2026-12-25"`));
    assert(totals.indexOf('Reporting from (IST)')<totals.indexOf('Total unique FOs'));
    assert.match(totals,/>2<\/b><span>Total unique FOs/);
    assert.match(totals,/<details class="disclosure"><summary>Visit totals<\/summary>[^]*?>Total visits<\/span>[^]*?<\/details>/);
    assert.match(totals,/>4<\/b><span>Total visits/);
    assert.match(totals,/>3<\/b><span>Reported \(visits\)/);
    assert.match(totals,/1 FO has multiple visits/);
    assert.match(totals,/>2<\/b><span>FOs reported/);
    assert.match(totals,/>0<\/b><span>FOs not reported/);
    assert.match(await foSummary({status:'absent'}),/0 unique FOs · 0 visits/);
    assert.match(await foSummary({status:'repeat'}),/1 unique FO · 3 visits/);
    assert.match(totals,/>1<\/b><span>Not reported \(visits\)/);
    assert.match(totals,/4 visits · 2 unique FOs/);
    assert.match(await foSummary({status:'reported'}),/3 visits · 2 unique FOs/);
    assert.match(await foSummary({status:'not'}),/1 visit · 1 unique FO</);
    assert.match(await foSummary({ops:'Other ops'}),/>1<\/b><span>Total unique FOs/);
    assert.match(await foSummary({hub:'absent'}),/>0<\/b><span>Total unique FOs/);
    const previous='2026-12-24';
    // Unissued visits expire at midnight; use issued visits at the boundaries.
    data.qc_tracker.push({...cleared,booking_id:'midnight',fo_id:'midnight',report_at:`${previous}T00:00:00+05:30`,reported_at:`${previous}T00:22:00+05:30`},
      {...cleared,booking_id:'last-ms',fo_id:'last-ms',report_at:`${previous}T23:59:59.999+05:30`,reported_at:'2026-12-25T00:01:00+05:30'});
    const stats=html=>[...html.matchAll(/<b style="color:[^"]+">(\d+)<\/b><span>/g)].map(m=>Number(m[1]));
    const priorDay=await foSummary({from:previous,to:previous});
    assert.deepEqual(stats(priorDay),[3,3,0,0,2,1,1,3]);
    assert.doesNotMatch(priorDay,/View repeat visits|Visit totals|Total visits|Reported \(visits\)|Not reported \(visits\)/);
    assert.match(priorDay,/3 visits · 3 unique FOs/);
    assert.match(priorDay,/from=2026-12-24&amp;to=2026-12-24&amp;status=attended/);
    const visitFilter=await foSummary({from:previous,to:previous,status:'reported'});
    assert.match(visitFilter,/outline:2px solid var\(--ok-text\)[^>]*><b[^>]*>3<\/b><span>FOs reported/);
    assert.deepEqual(stats(await foSummary({to:previous})),stats(priorDay));
    assert.deepEqual(stats(await foSummary({from:previous,to:'2026-12-25'})),[5,5,0,7,6,1,0,2,4,5,6]);
    for (const filters of [{},{status:'not'},{ops:'Other ops'},{hub:'absent'},{from:previous,to:'2026-12-25'}]) {
      const html=await foSummary(filters);
      const counts=stats(html);
      const [people,attended,absent]=counts;
      const separate=!filters.ops && !filters.hub;
      assert.equal(html.includes('<summary>Visit totals</summary>'),separate);
      const [visits,reported,missed]=separate ? counts.slice(3,6) : counts.slice(0,3);
      const [onTime,grace,late]=counts.slice(-5);
      assert.equal(people,attended+absent);
      assert.equal(visits,reported+missed);
      assert.equal(reported,onTime+grace+late);
      assert.equal(html.match(/%<\/strong>/g).length,separate ? 11 : 8);
      assert.doesNotMatch(html,/NaN%|Infinity%/);
    }
    assert.deepEqual(stats(await foSummary()),stats(totals));
    data.qc_tracker.splice(-2);
    console.log('FO and visit totals reconcile separately across filters and inclusive IST dates, defaulting to today');
    {
      const saved=data.qc_tracker;
      data.qc_tracker=Array.from({length:81},(_,i)=>({...cleared,booking_id:`visit-${i}`,fo_id:`person-${i===75?0:i}`,
        reported_at:i<76?cleared.reported_at:'',exit_at:i<76?cleared.exit_at:''}));
      const report=await foSummary();
      assert.deepEqual(stats(report).slice(0,6),[80,75,5,81,76,5]);
      assert.match(report,/93\.75%<\/strong> of FOs/);
      assert.match(report,/6\.25%<\/strong> of FOs/);
      assert.match(report,/93\.83%<\/strong> of visits/);
      assert.match(report,/6\.17%<\/strong> of visits/);
      assert.match(report,/status=repeat#fo-visits/);
      assert.match(await foSummary({status:'attended'}),/75 unique FOs · 76 visits/);
      assert.match(await foSummary({status:'absent'}),/5 unique FOs · 5 visits/);
      assert.match(await foSummary({status:'repeat'}),/1 unique FO · 2 visits/);
      data.qc_tracker=saved;
      console.log('80 FOs: 75 reported, 5 absent; 81 visits: 76 reported, 5 missed');
    }
    {
      const saved=data.qc_tracker;
      const scheduled=Date.parse(cleared.report_at);
      data.qc_tracker=[-1,0,1,900,901].map((seconds,i)=>({...cleared,booking_id:'delay-'+i,
        fo_id:'fo-'+i,reported_at:new Date(scheduled+seconds*1000).toISOString()}));
      data.qc_tracker.push({...cleared,booking_id:'miss',fo_id:'fo-0',reported_at:'',exit_at:''});
      const nowPage=await foSummary();
      assert.deepEqual(stats(nowPage),[5,5,0,6,5,1,2,2,1,2,5]);
      assert.match(nowPage,/aria-current="true"[^>]*>Today/);
      assert.match(nowPage,/83\.33%<\/strong> of visits/);
      assert.match(nowPage,/40%<\/strong> of reported visits/);
      const within=await foSummary({status:'grace'});
      assert.match(within,/2 visits · 2 unique FOs/);
      assert.match(within,/15m 00s late · Within grace/);
      assert.doesNotMatch(within,/Add reason/);
      assert.match(await foSummary({status:'late'}),/15m 01s late/);
      assert.match(await foSummary({status:'ontime'}),/4 visits · 4 unique FOs/);
      for(const d of ['2026-12-19','2026-12-18','2026-12-01','2026-11-30']) {
        data.qc_tracker.push({...cleared,booking_id:d,fo_id:d,report_at:`${d}T00:00:00+05:30`,reported_at:`${d}T00:00:00+05:30`});
      }
      const week=await foSummary({period:'week',hub:'blr',status:'reported'});
      const graceReport=await downloadVisits({period:'week',hub:'blr',status:'grace'});
      assert.equal(graceReport.summary['From date (IST)'],'2026-12-19');
      assert.deepEqual(graceReport.visits.map(r=>r[8]),['1s','15m 00s']);
      assert.match(week,/name="from"[^>]+value="2026-12-19"/);
      assert.match(week,/period=week&amp;hub=blr&amp;status=grace/);
      assert.match(week,/period=month&amp;hub=blr&amp;status=reported/);
      assert.deepEqual(stats(week),[6,6,0,7,6,1,3,2,1,2,6]);
      assert.deepEqual(stats(await foSummary({period:'month'})),[8,8,0,9,8,1,5,2,1,2,8]);
      assert.deepEqual(stats(await foSummary({period:'today'})),stats(nowPage));
      data.qc_tracker=saved;
      console.log('FO arrival percentages, grace boundary and IST date shortcuts passed');
    }
    const missed=await foSummary({status:'not'});
    assert.match(missed,/scope="col">Scheduled[^]*scope="col">Reported[^]*scope="col">Arrival/);
    assert.match(missed,/<details[^>]*name="fo-visit-reason"[^]*Add reason[^]*name="id" value="missed"[^]*<textarea[^>]*name="comment"[^]*Save reason/);
    const reason=new FormData();
    reason.set('id','missed');reason.set('keep','status=not');reason.set('comment','Transport delayed');
    const {saveLateComment}=require('../src/app/qc-tracker/actions');
    await assert.rejects(saveLateComment(reason),/status=not.*Late reason saved/);
    const updatedMissed=await foSummary({status:'not'});
    const savedReason=await downloadVisits({status:'reason_done'});
    assert.equal(savedReason.visits[0][11],'Transport delayed');
    assert(savedReason.header.includes('Reason added by'));
    const originalRole=account.role;
    account.role='ic';
    const opsFile=await downloadVisits({status:'reason_done'});
    assert.equal(opsFile.visits[0][11],'Transport delayed');
    assert(!opsFile.header.includes('Reason added by'));
    assert.equal(opsFile.visits[0].length,12);
    account.role='rsm';
    await assert.rejects(foExcel(new Request('https://example.test/api/qc-tracker/fo')),/denied/);
    account.role=originalRole;
    assert.match(updatedMissed,/Transport delayed/);
    assert.doesNotMatch(updatedMissed,/Add reason/);
    assert.doesNotMatch(await foSummary({status:'reported'}),/Transport delayed/);
    assert.match(await foSummary({status:'reported'}),/Add reason/);
    await assert.rejects(saveLateComment(reason),/already saved/);
    account.viewOnly=true;
    assert.doesNotMatch(await foSummary(),/Add reason|<textarea/);
    account.viewOnly=false;
    console.log('FO visit reasons are scoped to the selected visit, saved once, and hidden for view-only accounts');
    console.log('FO Analytics counts distinct people across reporting outcomes and preserves visit filters');
  }
  data.qc_tracker=savedRows;
  console.log('Analytics excludes cancelled clear-outs and counts each late ticket once');
  const {allocationVersion}=require("../src/lib/qc-cycle");
  const fresh={...booking,rigs:'2'};
  data.qc_tracker=[fresh];
  const beforeStart=await view('qc');
  assert.match(beforeStart,/data-ticket-action="startPrep"[^]*>Start preparing<\/button>/);
  assert.doesNotMatch(beforeStart,/name="rig"|>Mark ready<\/button>/);
  const quick=form('');quick.set('from','qc');quick.set('ready','1');quick.set('qcVersion',allocationVersion(fresh));
  quick.set('rig','1');
  quick.append('rig','1');
  assert.match((await saveTicket('prepareBooking',quick)).message,/Start preparing/);
  assert.equal(data.qc_tracker[0],fresh);
  const startForm=form('');startForm.set('from','qc');startForm.set('qcVersion',allocationVersion(fresh));
  assert(!(await saveTicket('startPrep',startForm)).failed);
  quick.set('qcVersion',allocationVersion(data.qc_tracker[0]));
  quick.set('rig','1');
  assert.match((await saveTicket('prepareBooking',quick)).message,/Enter all/);
  quick.append('rig','1');assert.match((await saveTicket('prepareBooking',quick)).message,/entered twice/);
  assert(!data.qc_tracker[0].ready_at);
  data.qc_tracker=[{...booking}];
  assert((await saveTicket('startPrep',startForm)).failed);
  startForm.set('qcVersion',allocationVersion(booking));
  const adminAccount=account;
  account={role:'qc',name:'First operator'};
  assert(!(await saveTicket('startPrep',startForm)).failed);
  const begun=data.qc_tracker[0];
  assert(begun.prep_at && !begun.ready_at && !begun.rig_ids);
  assert((await saveTicket('startPrep',startForm)).failed);
  account=adminAccount;
  const inProgress=await view('qc');
  assert.match(inProgress,/<b>1<\/b><span>Started preparing · 1 in progress/);
  assert.match(inProgress,/<b>0<\/b><span>Marked ready/);
  assert.match(inProgress,/QC preparing/);
  assert.match(inProgress,/Continue preparation[^]*>Mark ready<\/button>/);
  assert.doesNotMatch(await view('im'),/value="handover"/);
  quick.set('rig','1');assert((await saveTicket('prepareBooking',quick)).failed);
  quick.set('qcVersion',allocationVersion(begun));
  mock.timers.tick(125000);
  const prepared=await saveTicket('prepareBooking',quick);
  assert(!prepared.failed && /are ready/.test(prepared.message));
  const immediate=data.qc_tracker[0];
  assert.equal(immediate.rig_ids,'IC-1');assert(!immediate.issued_at);
  assert.equal(immediate.prep_at,begun.prep_at);
  assert.equal(immediate.prep_by,'First operator');
  assert.equal(immediate.ready_by,'Desk');
  assert.equal(Date.parse(immediate.ready_at)-Date.parse(immediate.prep_at),125000);
  assert((await saveTicket('prepareBooking',quick)).failed);
  const readyDetail=await view('qc');
  assert.match(readyDetail,/Prepared rigs \(1\)/);
  assert.match(readyDetail,/<b>1<\/b><span>Started preparing · 0 in progress/);
  assert.match(readyDetail,/<b>1<\/b><span>Marked ready/);
  assert.match(readyDetail,/Preparation time: <b>2m 05s<\/b>/);
  assert.match(await view('qc','not-found'),/<b>0<\/b><span>Marked ready/);
  mock.timers.setTime(now);
  console.log('QC separate start and ready times, actors, counters, invalid ICs, stale and repeated submit passed');
  // A partial physical return keeps the other checkouts intact.
  const partialReturn={...immediate,rigs:'2',reported_at:iso(-15),issued_at:iso(-10),issue_batch:'original',returned_at:iso(-5)};
  data.qc_tracker=[partialReturn];
  const partialHtml=await view('qc');
  assert.match(partialHtml,/Pull back IC-1/);
  assert.doesNotMatch(partialHtml,/Reassign IC numbers for Sample officer/);
  {
    const {slotLog,swapVersion,recoverPartialReturns}=require('../src/lib/qc-swaps');
    const split={...partialReturn,rigs:'3',rig_ids:'IC-2;IC-3'};
    data.qc_tracker=[split];
    data.qc_checks.push({check_id:'qc-return-e-pull',item_id:'IC-133',qc_status:'qc_pending',
      recorded_at:iso(-5),comment:'QC pullback for test, checkout original: damaged'});
    assert.match(await view('qc','IC-133'),/Reassign IC-133/);
    assert.equal(recoverPartialReturns([{...split,issue_batch:'later'}],data.qc_checks)[0].release_log,split.release_log);
    data.qc_checks.pop();
    split.release_log=slotLog(split,[{id:'IC-133',batch:'original',returned:'e-pull'},
      {id:'IC-2',batch:'original'},{id:'IC-3',batch:'original'}]);
    data.qc_tracker=[split];
    const partial=await view('qc','IC-133');
    assert.match(partial,/Reassignment needed \(1\)[^]*IC-133 · Sample officer[^]*Pulled back by IM[^]*Ticket test[^]*href="#pullback-test-e-pull"/);
    assert.match(partial,/id="pullback-test-e-pull"/);
    const outside=await view('qc','','',{from:'2026-12-26',to:'2026-12-26'});
    assert.match(outside,/href="\/qc-tracker\?view=qc&amp;from=2026-12-25&amp;to=2026-12-25#pullback-test-e-pull"/);
    assert.doesNotMatch(outside,/id="pullback-test-e-pull"/);
    assert.match(partial,/2 rigs with FO[^]*Reassign IC-133[^]*Pull back IC-2[^]*Pull back IC-3/);
    assert.doesNotMatch(partial,/Pull back IC-133/);
    const request=form('');
    request.set('returned','e-pull');request.set('rig','1');request.set('version',swapVersion(split));
    const update=()=>saveTicket('assignReturnedRig',request);
    const user=account;
    account={role:'im',name:'Manager'};assert((await update()).failed);
    account={role:'qc',name:'QC',viewOnly:true};assert((await update()).failed);
    account.viewOnly=false;
    for(const value of ['','1a','133','2','999']) {
      request.set('rig',value);
      assert((await update()).failed);
    }
    request.set('rig','1');
    data.qc_tracker.push({...booking,booking_id:'other',rig_ids:'IC-1'});
    assert((await update()).failed);data.qc_tracker.pop();
    const saved=await Promise.all([update(),update()]);
    assert.equal(saved.filter(r=>!r.failed).length,1);
    assert.equal(data.qc_tracker[0].rig_ids,'IC-2;IC-3');
    const after=await view('qc','IC-133');
    assert.match(after,/IC-133 → IC-1 · Reserved/);
    assert.doesNotMatch(after,/Reassignment needed|Reassign IC-133/);
    account=user;
    const im=await view('im','IC-1');
    assert.match(im,/IC-133 → IC-1 · Reserved/);
    assert.match(im,/Replacement ready: IC-1[^]*Issue replacement/);
    assert.doesNotMatch(im,/value="exit"/);
    assert((await saveTicket('imStep',form('exit'))).failed);
    console.log('Individual QC return: only the returned row changes and IM sees the replacement');
  }
  const reopened={...booking,rigs:'2',reported_at:partialReturn.reported_at,returned_at:iso(-1)};
  data.qc_tracker=[reopened];
  const returnedHtml=await view('qc');
  assert.match(returnedHtml,/id="reassign-test"[^]*>Reassign IC numbers<\/button>[^]*Start preparing<\/button>/);
  assert.doesNotMatch(returnedHtml,/data-ticket-action="pullBack"/);
  const replacementForm=form('');
  replacementForm.set('from','qc');replacementForm.set('qcVersion',allocationVersion(reopened));
  assert(!(await saveTicket('startPrep',replacementForm)).failed);
  const reassignDialog=(await view('qc')).match(/<dialog[^>]+aria-label="Reassign IC numbers for Sample officer"[^]*?<\/dialog>/)[0];
  assert.equal(reassignDialog.match(/name="rig"/g).length,2);
  assert.match(reassignDialog,/>Update<\/button>/);
  const lookup=store.getItemsByIds;
  for (const item_id of ['IC-101','IC-102']) {
    data.items.push({item_id,item_type:'rig',status:'in_stock',current_hub:'blr'});
    data.qc_checks.push({item_id,qc_status:'pass',recorded_at:iso(-1)});
  }
  store.getItemsByIds=async()=>new Map(data.items.map(i=>[i.item_id,i]));
  replacementForm.set('qcVersion',allocationVersion(data.qc_tracker[0]));
  replacementForm.set('ready','1');
  replacementForm.set('rig','101');
  replacementForm.append('rig','101');
  assert.match((await saveTicket('prepareBooking',replacementForm)).message,/entered twice/);
  assert(!data.qc_tracker[0].ready_at);
  replacementForm.set('rig','101');replacementForm.append('rig','102');
  assert(!(await saveTicket('prepareBooking',replacementForm)).failed);
  const updated=data.qc_tracker[0];
  assert.equal(updated.rig_ids,'IC-101;IC-102');
  assert(updated.ready_at && !updated.issued_at && !updated.issue_batch);
  assert.equal(updated.returned_at,reopened.returned_at);
  assert.equal(updated.reported_at,reopened.reported_at);
  const updatedQc=await view('qc');
  assert.match(updatedQc,/Ready for IM handover[^]*IC-101[^]*IC-102/);
  assert.doesNotMatch(updatedQc,/data-ticket-action="pullBack"|aria-label="Pull back IC-/);
  assert.match(updatedQc,/Pull back available \(0\)/);
  assert.match(await view('im'),/IC-101[^]*IC-102/);
  // Inline Reassign replaces only one IC on the same ticket, without a transfer or issue.
  for (const team of ['qc','im']) {
    const card=await view(team);
    assert.match(card,/<button [^>]*aria-label="Reassign rig IC-102"/);
    assert.doesNotMatch(card,/move=IC-102/);
    const swap=form('');
    for(const [k,v] of Object.entries({from:team,previousRig:'IC-102',allocationVersion:allocationVersion(updated),rig:'1'}))swap.set(k,v);
    const update=()=>saveTicket('replaceReservedRig',swap);
    const oldAccount=account;
    account={role:team,name:'Desk'};
    for(const bad of ['','102','101','invalid','999']) {
      swap.set('rig',bad);
      assert((await update()).failed);
      assert.equal(data.qc_tracker[0],updated);
    }
    swap.set('rig','1');
    for(const patch of [{handover_owner:'busy'},{issued_at:iso(0)},{exit_at:iso(0)},{cancel_at:iso(0)},{updated_at:iso(-10)}]){
      data.qc_tracker[0]={...updated,...patch};
      assert((await update()).failed);
    }
    data.qc_tracker[0]=updated;
    data.qc_tracker.push({...booking,booking_id:'other',rig_ids:'IC-1'});
    assert.match((await update()).message,/already reserved/);
    data.qc_tracker.pop();
    data.items[0].current_hub='elsewhere';
    assert((await update()).failed);
    data.items[0].current_hub='blr';
    data.qc_checks.push({item_id:'IC-1',qc_status:'fail',recorded_at:iso(0)});
    assert((await update()).failed);
    data.qc_checks.pop();
    account.viewOnly=true;assert((await update()).failed);account.viewOnly=false;
    const results=await Promise.all([update(),update()]);
    assert.equal(results.filter(r=>!r.failed).length,1);
    const savedSwap=data.qc_tracker[0];
    assert.equal(savedSwap.rig_ids,'IC-101;IC-1');
    assert.match(savedSwap.edit_reason,/IC-102 with IC-1/);
    for(const key of ['fo_id','booking_id','issued_at','returned_at','prep_at','ready_at'])assert.equal(savedSwap[key],updated[key]);
    const refreshed=await view(team);
    assert.match(refreshed,/Reassign rig IC-1"/);
    assert.doesNotMatch(refreshed,/Reassign rig IC-102"/);
    data.qc_tracker[0]=updated;account=oldAccount;
  }
  console.log('Inline QC and IM IC replacement, permissions, validation, stale checks and repeat saves passed');
  const stalePull=form('');
  for(const [key,val] of Object.entries({reason:'Old form',returnRig:'IC-101',from:'qc',allocationVersion:allocationVersion(updated)}))stalePull.set(key,val);
  assert((await saveTicket('pullBack',stalePull)).failed);
  assert.equal(data.qc_tracker[0],updated);
  data.qc_tracker=[{...updated,issued_at:iso(0),issue_batch:'new'}];
  assert.match(await view('qc'),/Pull back IC-101/);
  data.items.length=1;data.qc_checks.length=1;store.getItemsByIds=lookup;
  console.log('QC full-return reassignment, validation, IM visibility and reissue passed');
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
  const {returnHistory}=require('../src/lib/qc-return');
  release.set('allocationVersion',allocationVersion(data.qc_tracker[0]));
  release.set('receiver','Forged name');
  const previousAccount=account;
  account={...account,name:'Second operator'};
  assert(!(await saveTicket('pullBack',release)).failed);
  account=previousAccount;
  data.qc_tracker[0].edit_reason='Later unrelated edit';
  const releases=await returnHistory(store,'test');
  assert.deepEqual(releases.map(r=>[r.receiver,r.rigs,r.reservation]),[
    ['Second operator',['IC-1'],true],['Desk',['IC-2'],true],
  ]);
  assert(!data.qc_tracker[0].returned_at);
  console.log('Individual reservation release, stale selection and reassignment links passed');
  {
    const {allocationSlots,swapVersion,pendingSwaps,reservations}=require('../src/lib/qc-swaps');
    const current=()=>data.qc_tracker[0];
    const pull=async (...ids)=>{
      const fd=form('');fd.set('allocationVersion',allocationVersion(current()));
      fd.set('reason','Replace');ids.forEach(id=>fd.append('returnRig',id));
      const result=await saveTicket('pullBack',fd);
      assert(!result.failed,result.message);
    };
    const replacement=(before,after)=>{
      const fd=form('');
      fd.set('returned',allocationSlots(current()).find(s=>s.id===before).returned);
      fd.set('version',swapVersion(current()));fd.set('rig',after);
      return ()=>saveTicket('assignReturnedRig',fd);
    };
    for(const item_id of ['IC-101','IC-133','IC-145','IC-208','IC-209']) {
      data.items.push({item_id,item_type:'rig',status:'in_stock',current_hub:'blr'});
      data.qc_checks.push({item_id,qc_status:item_id==='IC-208'?'repaired':'pass',recorded_at:iso(-60)});
    }
    store.getItemsByIds=async()=>new Map(data.items.map(i=>[i.item_id,i]));
    const stock=JSON.stringify([data.items,data.qc_checks]);
    const visit={...immediate,rigs:'3',rig_ids:'IC-101;IC-133;IC-145',note:'Original kit'};
    data.qc_tracker=[visit];
    await pull('IC-133');
    const page=await view('qc');
    assert.match(page,/Reassignment needed \(1\)[^]*IC-133 · Sample officer[^]*Pulled back by QC/);
    assert.match(page,/Reassign IC-133/);
    assert.doesNotMatch(page,/Reassign rig IC-|Reassign IC-101|Reassign IC-145|Continue preparation/);
    assert.equal(current().rig_ids,'IC-101;IC-145');
    assert(!current().ready_at && !current().returned_at);
    assert((await saveTicket('prepareBooking',form(''))).failed);
    assert((await replacement('IC-133','145')()).failed);
    data.qc_checks.push({item_id:'IC-101',qc_status:'fail',recorded_at:iso(5)},
      {item_id:'IC-101',qc_status:'pass',recorded_at:iso(6)});
    assert.match((await replacement('IC-133','208')()).message,/QC changed for IC-101/);
    data.qc_checks.splice(-2);
    const update=replacement('IC-133','208');
    assert(!(await update()).failed);
    assert((await update()).failed);
    assert.equal(current().rig_ids,'IC-101;IC-208;IC-145');
    assert.equal(current().note,visit.note);assert.equal(current().fo_id,visit.fo_id);
    assert(current().ready_at && !current().issued_at && !current().returned_at);
    assert.deepEqual(pendingSwaps(current()),[]);
    for(const team of ['qc','im']) {
      const html=await view(team,'IC-133');
      assert.match(html,/IC-133 → IC-208 · Reserved/);
      assert.doesNotMatch(html,/Reassignment needed|Issue replacement|Reassign IC-133/);
    }
    assert.deepEqual(allocationSlots({...current(),issued_at:iso(0),issue_batch:'issued'}),[]);
    await pull('IC-208','IC-145');
    assert.match(await view('qc'),/Reassignment needed \(2\)/);
    assert(!(await replacement('IC-145','209')()).failed);
    assert.deepEqual(reservations(current()),['IC-101','IC-209']);
    assert(!current().ready_at);
    assert.match(await view('qc'),/Reassignment needed \(1\)[^]*Reassign IC-208/);
    assert(!(await replacement('IC-208','1')()).failed);
    assert.equal(current().rig_ids,'IC-101;IC-1;IC-209');
    assert.equal((await returnHistory(store,'test')).length,2);
    assert.equal(JSON.stringify([data.items,data.qc_checks]),stock);
    data.hubs.push({hub_id:'pune',city:'Pune',name:'Pune'});
    data.qc_tracker=[{...visit,hub:'pune'}];
    account={...account,role:'im'};
    await pull('IC-133');
    assert.match(await view('im'),/Pulled back by IM[^]*Reassign IC-133/);
    const replace=replacement('IC-133','208');
    assert((await replace()).failed,'wrong hub');
    for(const item of data.items.slice(1))item.current_hub='pune';
    assert(!(await replace()).failed);
    assert.equal(current().rig_ids,'IC-101;IC-208;IC-145');
    account=previousAccount;
    data.hubs.pop();data.items.length=1;data.qc_checks.length=1;store.getItemsByIds=lookup;
    console.log('Pre-issue pullback: one IC, repeated releases, QC and IM ownership, no custody changes passed');
  }
  const originalVisit={...booking,prep_at:iso(-5),rig_ids:'IC-1',ready_at:iso(-3)};
  // 00:30 IST is still the previous UTC day. Newest date first, earliest hour first.
  data.qc_tracker=[0,840,750].map((minutes,i)=>({...originalVisit,booking_id:`date-${i}`,report_at:iso(minutes)}));
  const todayQc=await view('qc');
  for(const field of ['from','to']) {
    assert.match(todayQc,new RegExp(`type="date"[^>]*name="${field}"[^>]*value="2026-12-25"`));
  }
  assert.match(todayQc,/Prepared rigs \(1\)/);
  assert.doesNotMatch(todayQc,/26 Dec 2026 ·/);
  mock.timers.setTime(Date.parse('2026-12-25T18:30:00Z'));
  const afterMidnight=await view('qc');
  assert.match(afterMidnight,/name="from" value="2026-12-26"/);
  assert.match(afterMidnight,/name="to" value="2026-12-26"/);
  assert.match(afterMidnight,/Prepared rigs \(2\)/);
  mock.timers.setTime(now);
  const preparedSections=(await view('qc','','',{from:'2026-12-25',to:'2026-12-26'})).split('Prepared rigs (')[1];
  const headings=[...preparedSections.matchAll(/<h3 class="hourHeading">([^<]+)/g)].map(m=>m[1]);
  assert.deepEqual(headings.map(h=>h.split(' · ')[0]),['26 Dec 2026','26 Dec 2026','25 Dec 2026']);
  assert.match(headings[0],/12 AM–2 AM IST/);
  assert.match(headings[1],/2 AM–4 AM IST/);
  data.qc_tracker=['10:00','10:59','11:00','11:59','12:00'].map((time,i)=>({
    ...originalVisit,booking_id:`slot-${i}`,report_at:`2026-12-29T${time}:00+05:30`,
  }));
  const selectedDay=await view('qc','','',{from:'2026-12-29',to:'2026-12-29'});
  assert.match(selectedDay,/href="\/qc-tracker\?view=qc"[^>]*>Reset to today</);
  const slots=selectedDay.split('Prepared rigs (')[1];
  assert.deepEqual([...slots.matchAll(/<h3 class="hourHeading">([^<]+)/g)].map(m=>m[1]),[
    '29 Dec 2026 · 10 AM–12 PM IST (4)','29 Dec 2026 · 12 PM–2 PM IST (1)',
  ]);
  data.qc_tracker=['27','29','28'].map(day=>({...originalVisit,booking_id:`day-${day}`,
    report_at:`2026-12-${day}T04:00:00+05:30`}));
  const preparedDates=async filters=>{
    const section=(await view('qc','','',filters)).split('Prepared rigs (')[1];
    return [...section.matchAll(/<h3 class="hourHeading">(\d+ Dec 2026) ·/g)].map(m=>m[1]);
  };
  assert.deepEqual(await preparedDates({}),[]);
  assert.deepEqual(await preparedDates({from:'',to:''}),['29 Dec 2026','28 Dec 2026','27 Dec 2026']);
  assert.deepEqual(await preparedDates({from:'2026-12-27',to:'2026-12-28'}),['28 Dec 2026','27 Dec 2026']);
  console.log('Prepared rigs: newest reporting date first with and without date filters passed');
  data.qc_tracker=[
    {...originalVisit,booking_id:'done',fo_name:'Cleared visit',exit_at:iso(-1)},
    {...originalVisit,booking_id:'issued',fo_name:'Issued visit',issued_at:iso(-2),issue_batch:'batch'},
    {...originalVisit,booking_id:'waiting',fo_name:'Waiting visit',reported_at:iso(-4)},
    {...originalVisit,booking_id:'leave',fo_name:'Leave visit',leave_at:iso(-1)},
    {...originalVisit,booking_id:'cancel',fo_name:'Cancelled visit',cancel_at:iso(-1)},
  ];
  const preparedGroups=(await view('qc')).split('Prepared rigs (')[1];
  assert.match(preparedGroups,/^4\)/);
  assert.match(preparedGroups,/href="#qc-ongoing"[^>]*>Ongoing \(2\)/);
  assert.match(preparedGroups,/href="#qc-completed"[^>]*>Completed \(1\)/);
  const sections=preparedGroups.split(/<h3 id="qc-(?:ongoing|completed|leave)"/);
  assert.equal(sections.length,4);
  assert.match(sections[1],/Ongoing \(2\)[^]*Waiting visit[^]*Issued visit/);
  assert.doesNotMatch(sections[1],/Cleared visit|Leave visit/);
  assert.match(sections[2],/Completed \(1\)[^]*Cleared visit/);
  assert.doesNotMatch(sections[2],/Waiting visit|Issued visit|Leave visit/);
  assert.match(sections[3],/On leave \(1\)[^]*Leave visit/);
  assert.doesNotMatch(preparedGroups,/Cancelled visit/);
  assert.match(await view('qc','cleared visit'),/No ongoing tickets for these filters\.[^]*Completed \(1\)/);
  console.log('Prepared rigs: separate ongoing, completed and leave sections passed');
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
  data.qc_tracker[0]={...waitingVisit,report_at:iso(1440)};
  const futureAlert=await view('qc');
  assert.match(futureAlert,/view=qc&amp;from=2026-12-26&amp;to=2026-12-26#replacement-test/);
  assert.match(futureAlert,/view=qc&amp;from=&amp;to=#prepare/);
  assert.match(await view('qc','','',{from:'2026-12-26',to:'2026-12-26'}),/id="replacement-test"/);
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
  // Pending RTD and incoming passes are neither received stock nor work with QC.
  data.items.push({...data.items[1]}, {item_id:'IC-9',item_type:'rig',status:'with_qc',current_hub:'pune'});
  data.qc_checks.push({item_id:'IC-9',qc_status:'fail',recorded_at:iso(-15)});
  data.qc_tracker.push({...booking,booking_id:'incoming',rig_ids:'IC-4',prep_at:iso(-5)});
  const splitStock=await view('qc');
  assert.match(splitStock,/<b>4<\/b><span>Rigs in stock · excl. RTD/);
  assert.match(splitStock,/<b>1<\/b><span>RTD in stock/);
  assert.match(splitStock,/<b>5<\/b><span>Total in stock · 2 available/);
  assert.match(splitStock,/<b>1<\/b><span>With QC · awaiting result/);
  assert.match(splitStock,/<b>2<\/b><span>Pending IM receipt<br\/>1 passed · 1 RTD/);
  assert.match(splitStock,/<b>Pune<\/b><\/td><td>3<\/td><td>1<\/td><td><b>4<\/b><\/td><td>1<\/td><td>1<\/td><td>1<\/td><td>1<\/td>/);
  const incoming=splitStock.split('Pending receipt (2)')[1].split('</details>')[0];
  assert.match(incoming,/Unreserved \(1\)[^]*IC-3[^]*Already reserved \(1\)[^]*IC-4/);
  assert.deepEqual(splitStock.split('Show available rigs (2)')[1].split('</details>')[0].match(/IC-\d+/g),['IC-1','IC-2']);
  data.qc_tracker.pop();
  console.log('QC received, pending, reserved, failed and unique city counts passed');
  data.hubs.pop();data.items.length=1;data.qc_checks.length=1;data.qc_tracker.pop();
  const prepPopup=qc.match(/<dialog[^>]+aria-label="Prepare rigs for Sample officer"[^]*?<\/dialog>/)?.[0];
  assert.match(prepPopup,/IC number 1[^]*IC-[^]*Cancel[^]*Mark ready/);
  assert.doesNotMatch(prepPopup,/Sample store|Bangalore|Kit:|Update IC|Start preparing|Back to ticket/);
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
  const defaultQueue=await view('qc');
  assert.match(defaultQueue,/#6 Midnight/);
  assert.doesNotMatch(defaultQueue,/#7 Tomorrow/);
  const grouped=await view('qc','','',{from:'2026-12-25',to:'2026-12-26'});
  const sequence=['FOs already reported · longest wait first (2)','#1 First arrival','#2 Sample officer',
    '25 Dec 2026 · 12 PM–2 PM IST (3)','#3 Scheduled officer','#4 Same hour',
    '#5 Later','10 PM–12 AM IST (1)','#6 Midnight','26 Dec 2026 · 12 PM–2 PM IST (1)','#7 Tomorrow'];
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
    assert.match(before, /href="#im-clear-out"><b>1<\/b><span>FO clear out · Pending ↓/);
    assert.match(before, /href="#im-completed"><b>0<\/b><span>FO clear out · Done ↓/);
    assert.match(after.split('id="im-completed"')[0], /FO clear out · Pending \(1\)[^]*id="im-test"/);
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
    if(role!=='im') {
      await assert.rejects(saveTicket('imStep',exit),/denied/);
      await assert.rejects(saveTicket('imStep',confirm),/denied/);
      assert.equal(data.qc_tracker[0],issuedTicket);
      continue;
    }
    assert.match((await saveTicket('imStep',exit)).message,/must confirm assets handover/);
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
  for(const role of ['ic','qc']) {
    account.role=role;
    for(const from of ['qc','im','ops','']) {
      const exit=form('exit');exit.set('from',from);
      await assert.rejects(saveTicket('imStep',exit),/denied/);
      assert(!data.qc_tracker[0].exit_at);
    }
  }
  account.role='admin';
  account.viewOnly=true;
  assert((await saveTicket('imStep',form('exit'))).failed);
  account.viewOnly=false;
  assert(!(await saveTicket('imStep',form('exit'))).failed);
  assert(data.qc_tracker[0].exit_at);
  data.qc_tracker[0]=confirmed;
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
  {
    const original=data.qc_tracker;
    const finished=original[0];
    data.qc_tracker=[finished,{...booking,booking_id:'away',leave_at:iso(0)},
      {...finished,booking_id:'cancelled',cancel_at:iso(0)}];
    const done=await view('im');
    assert.match(done,/href="#im-clear-out"><b>0<\/b><span>FO clear out · Pending ↓/);
    assert.match(done,/href="#im-completed"><b>1<\/b><span>FO clear out · Done ↓/);
    assert.match(done,/id="im-clear-out"[^]*Pending \(0\)[^]*id="im-completed"[^]*Tickets completed \(1\)[^]*id="im-test"[^]*>Done<[^]*id="im-leave"[^]*id="im-away"/);
    assert.doesNotMatch(done,/id="im-cancelled"/);
    data.qc_tracker.push({...finished,booking_id:'overnight',report_at:iso(-1440)});
    assert.match(await view('im'),/href="#im-completed"><b>2<\/b>/);
    assert.match(await view('im','','',{date:'2026-12-24'}),/href="#im-completed"><b>1<\/b>[^]*id="im-overnight"/);
    data.qc_tracker=original;
  }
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
  assert.doesNotMatch(timeline,/value="exit"|>FO clear out<\/button>/);
  const stages=[...timeline.matchAll(/class="stepLabel">([^<]+)<\/span><span class="stepTime">([^]*?)<\/span>/g)];
  assert.deepEqual(stages.map(s=>s[1]),['Token booked','QC start preparing','Rigs ready with QC','FO reported','Assets handover starts','Assets handover complete','FO clear out']);
  assert.match(stages[4][2],/11:48:00/);
  assert.match(stages[5][2],/11:58:00/);
  assert.equal(stages[6][2],'—');
  data.qc_tracker=[held];
  assert.match(await opsHtml(),/Assets handover complete<\/span><span class="stepTime">—/);
  account.role='ic';
  for (const visit of [issuedTicket,confirmed,completedTicket]) {
    data.qc_tracker=[visit];
    const ops=await opsHtml();
    assert.doesNotMatch(ops,/value="exit"|>FO clear out<\/button>/);
    assert.match(ops,/class="stepLabel">FO clear out<\/span>/);
    if (!visit.confirmed_at) assert.match(ops,/Assets handover complete<\/span><span class="stepTime">—/);
    if(visit.exit_at) assert.match(ops,/FO clear out<\/span><span class="stepTime">25 Dec/);
  }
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
  {
    const {canIssue}=require('../src/lib/qc-cycle');
    const {needsReassignment,reservations}=require('../src/lib/qc-swaps');
    const {kitCounts}=require('../src/lib/qc-tracker');
    const prevGet=store.getItemsByIds, prevItems=data.items, prevChecks=data.qc_checks;
    const ids=['IC-320','IC-16','IC-416','IC-400'];
    data.items=ids.map(item_id=>({item_id,item_type:'rig',current_hub:'blr',status:'in_stock'}));
    data.qc_checks=ids.map(item_id=>({item_id,qc_status:'pass',recorded_at:iso(-40)}));
    store.getItemsByIds=async()=>new Map(data.items.map(i=>[i.item_id,i]));
    const stock=JSON.stringify([data.items,data.qc_checks]);
    const four={...booking,rigs:'4',kit:'8;4;4;1;0;',rig_ids:ids.join(';'),reported_at:iso(-5),
      prep_at:iso(-12),prep_by:'Preparer',ready_at:iso(-10),ready_by:'Preparer'};
    const current=()=>data.qc_tracker[0];
    const change=(from,rigs,remove=[])=>{
      const fd=form('');
      for(const [key,value] of Object.entries({from,rigs,reason:'Plan changed',allocationVersion:allocationVersion(current())}))fd.set(key,value);
      for(const id of remove)fd.append('returnRig',id);
      return fd;
    };
    const reduce=fd=>saveTicket('changeRigCount',fd);
    for(const path of ['qc','ops','direct','ops-reserved']){
      data.qc_tracker=[four];
      account.role='ic';
      const ops=await opsHtml();
      assert.match(ops,/Edit rig count/);
      assert.doesNotMatch(ops,/<summary>Edit<\/summary>|Cancel booking/);
      const stale=change('ops','2',ids.slice(2));
      if(path==='ops-reserved'){
        assert((await reduce(change('ops','2'))).failed);
        assert((await reduce(change('ops','2',['IC-400','IC-400']))).failed);
        assert(!(await reduce(stale)).failed);
      }else{
        account.role='qc';
        assert.match(await view('qc'),/name="reduceCount"/);
        const fd=change('qc','',ids.slice(2));
        if(path==='direct') fd.set('reduceCount','yes');
        assert(!(await saveTicket('pullBack',fd)).failed);
        if(path!=='direct'){
          assert(needsReassignment(current()));
          assert.match(await view('qc'),/Reduce rig count[^]*value="2"/);
          assert((await reduce(change('qc','1'))).failed);
          assert((await reduce(change('qc','5'))).failed);
          account.role=path==='ops'?'ic':'qc';
          assert(!(await reduce(change(path,'2'))).failed);
        }
      }
      assert.equal(current().rigs,'2');
      assert.deepEqual(reservations(current()),ids.slice(0,2));
      assert(!needsReassignment(current()) && !canIssue(current()));
      assert.deepEqual(kitCounts(current()),[4,2,2,1,0,2]);
      for(const key of ['reported_at','prep_at','prep_by','fo_id','report_at'])assert.equal(current()[key],four[key]);
      assert.match(current().edit_reason,/4 → 2.*Plan changed/);
      assert.deepEqual((await returnHistory(store,'test'))[0].rigs,ids.slice(2));
      account.role='ic';
      assert((await reduce(stale)).failed);
      account.role='qc';
      const html=await view('qc');
      assert.doesNotMatch(html,/Reassignment needed|Reassign IC-416|IC number 3/);
      assert.match(html,/Continue preparation/);
      const ready=change('qc','');
      ready.set('ready','1');ready.set('qcVersion',allocationVersion(current()));
      ids.slice(0,2).forEach(id=>ready.append('rig',id));
      const result=await saveTicket('prepareBooking',ready);
      assert(!result.failed,result.message);
      assert(canIssue(current()));
    }
    account.role='ic';
    for(const state of [{handover_owner:'im',hand_at:iso(-1)},{issued_at:iso(-1)},{issue_batch:'receipt'},
      {returned_at:iso(-1)},{cancel_at:iso(-1)},{leave_at:iso(-1)},{exit_at:iso(-1)},{report_at:iso(-1440)}]){
      data.qc_tracker=[{...four,...state}];
      assert((await reduce(change('ops','5'))).failed);
      assert.equal(current().rigs,'4');
    }
    data.qc_tracker=[{...four,prep_at:'',ready_at:'',rig_ids:''}];
    for(const invalid of ['0','2.5','21','','3e0'])assert((await reduce(change('ops',invalid))).failed);
    account.viewOnly=true;assert((await reduce(change('ops','5'))).failed);delete account.viewOnly;
    account.role='qc';await assert.rejects(reduce(change('ops','5')),/denied/);
    account.role='ic';
    assert(!(await reduce(change('ops','5'))).failed);
    assert.equal(current().rigs,'5');assert.equal(current().reported_at,four.reported_at);
    assert.equal(JSON.stringify([data.items,data.qc_checks]),stock);
    store.getItemsByIds=prevGet;data.items=prevItems;data.qc_checks=prevChecks;
    console.log('After FO arrival: Ops count edits, QC pullback reductions, kit, history, readiness and locked tickets passed');
  }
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
  const records=async (archive,filters={})=>{
    const tree=await page({searchParams:Promise.resolve({view:'records',archive,...filters})});
    const part=find(tree,'RecordsView');return render(part.type(part.props));
  };
  data.qc_tracker=[
    {...completedTicket,booking_id:'yesterday',fo_name:'Previous day',report_at:'2026-12-24T18:29:00Z'},
    {...completedTicket,booking_id:'today',fo_name:'Current day',report_at:'2026-12-24T18:30:00Z'},
    {...booking,booking_id:'tomorrow',fo_name:'Next day',report_at:'2026-12-25T18:30:00Z'},
  ];
  const daily=await records();
  for(const field of ['from','to']) assert(daily.includes(`name="${field}" value="2026-12-25"`));
  assert.match(daily,/Current day/);
  assert.doesNotMatch(daily,/Previous day|Next day/);
  const range=await records('',{from:'2026-12-24',to:'2026-12-25'});
  assert.match(range,/Previous day/);
  assert.match(range,/Current day/);
  assert.doesNotMatch(range,/Next day/);
  assert.match(range,/href="\/qc-tracker\?view=records"[^>]*>Reset</);
  console.log('Cycle records default to today in IST and respect custom date ranges');
  data.qc_tracker=[completedTicket];
  const adminOps=await opsHtml();
  assert.match(adminOps,/Tickets completed/);
  assert.doesNotMatch(adminOps,/Stock warning:|free right now|Cancel ticket|Cancel booking/);
  const doneIm=await view('im');
  assert.match(doneIm,/>Done</);
  assert.doesNotMatch(doneIm,/Cancel ticket|Cancel booking|data-ticket-action="imCancel"/);
  assert.doesNotMatch(await view('qc'),/Cancel ticket/);
  assert.doesNotMatch(await records(),/name="ids"|Cancel selected/);
  cancel.set('reason_pick','Wrong booking');
  for (const from of ['ops','qc','im']) {
    cancel.set('from',from);
    const denied=await saveTicket(from==='im'?'imCancel':'cancelBooking',cancel);
    assert(denied.failed);
    assert.match(denied.message,/complete and cannot be cancelled/);
    assert.equal(data.qc_tracker[0],completedTicket);
  }
  cancel.delete('from');
  account.role='ic';
  assert.doesNotMatch(await opsHtml(),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',cancel)).failed);
  account.role='im';assert((await saveTicket('imCancel',cancel)).failed);
  account.role='admin';account.viewOnly=true;
  assert.doesNotMatch(await opsHtml(),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',cancel)).failed);
  account.viewOnly=false;
  data.qc_tracker=[confirmed];
  assert.match(await opsHtml(),/Cancel ticket/);
  assert.match(await view('im'),/Cancel ticket/);
  assert.match(await view('qc'),/Cancel ticket/);
  assert((await saveTicket('cancelBooking',form(''))).failed);
  for(const b of [booking,first,held,issuedTicket,confirmed]) {
    data.qc_tracker[0]=b;
    assert(!(await saveTicket('cancelBooking',cancel)).failed);
    const saved=data.qc_tracker[0];
    assert(saved.cancel_at && saved.cancel_by==='Desk' && saved.cancel_reason==='Wrong booking');
    for(const k of ['rig_ids','issued_at','issue_batch','confirmed_at','exit_at']) assert.equal(saved[k],b[k]);
    assert((await saveTicket('cancelBooking',cancel)).failed);
    assert.equal(data.qc_tracker[0],saved);
  }
  const leaveTicket={...first,booking_id:'leave',leave_at:iso(0)};
  data.qc_tracker=[completedTicket,leaveTicket,{...booking,booking_id:'active'}];
  const mixed=await records();
  assert.match(mixed,/name="ids"[^>]*value="active"/);
  assert.doesNotMatch(mixed,/name="ids"[^>]*value="(?:test|leave)"/);
  cancel.set('ids','test');
  const {cancelSelected}=require('../src/app/qc-tracker/actions');
  await assert.rejects(cancelSelected(cancel),/Cancelled 0 bookings.*already closed/);
  cancel.append('ids','leave');
  cancel.append('ids','active');
  await assert.rejects(cancelSelected(cancel),/Cancelled 1 booking.*already closed/);
  assert.equal(data.qc_tracker[0],completedTicket);
  assert.equal(data.qc_tracker[1],leaveTicket);
  assert(data.qc_tracker[2].cancel_at);
  data.qc_tracker=savedBookings;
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
