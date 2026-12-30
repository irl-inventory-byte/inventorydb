// node --import tsx scripts/test-inventory-daily.cjs — no writes outside session-local tables.
const assert = require('node:assert/strict');
const schema = require('node:fs').readFileSync(require('node:path').join(__dirname,'../db/schema.sql'),'utf8');
function temporaryTable(name) {
  const start = `create table if not exists ${name} (`;
  const definition = schema.split(start)[1].split(');')[0];
  return `create temporary table ${name} (${definition});`;
}
const { Client } = require('pg');
const { renderToStaticMarkup } = require('react-dom/server');
const db = new Client({connectionString: process.env.DATABASE_URL});
const stub = (path, exports) => { require.cache[require.resolve(path)] = {exports}; };
require.extensions['.css'] = m => m.exports = {};
let user = {role:'im', email:'test@example.test'};
const store = {pool:db, state:'postgres', whenReady:async()=>{}};
stub('../src/lib/store', {getSwitching:()=>store});
stub('../src/lib/authz', {isViewOnlyRequest:async()=>false, requireRole:async(...roles)=>{
  if (!roles.includes(user.role)) throw Error('denied');
  return user;
}});
const {captureDaily, dailyReport, dailyFilters, savedInventoryDates} = require('../src/lib/inventory-daily');
const {DEMO_RIG_VIEWER_EMAILS} = require('../src/lib/rsm');
const {readXlsx} = require('../src/lib/xlsx-read');
const {GET} = require('../src/app/api/inventory-status/daily/route');
// The download button uses fetch, so its URL isn't in the static markup.
const DownloadExcel = require('../src/app/item-status/DownloadExcel').default;
let downloadHref;
stub('../src/app/item-status/DownloadExcel', {__esModule:true, default:props=>{
  downloadHref=props.href;
  return require('react').createElement(DownloadExcel,props);
}});
const page = require('../src/app/item-status/daily/page').default;
const html = async (filters={})=>renderToStaticMarkup(await page({searchParams:Promise.resolve(filters)}));
const read = async (filters={})=>dailyReport(user, dailyFilters(new URLSearchParams(filters)),filters.compare);
const download = (filters={})=>GET(new Request('https://example.test/api/inventory-status/daily?'+new URLSearchParams(filters)));
async function sheets(filters) {
  const response = await download(filters);
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  return readXlsx(Buffer.from(await response.arrayBuffer())).map(s=>s.values);
}
// Hold the owner's Slack response, not the database. A missing post must fail
// the test even though dailyTick catches delivery errors internally.
async function duringDelivery(owner, now, post, check) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pending = owner(async text => {
    await post(text);
    started.resolve(true);
    await release.promise;
  }, now);
  try {
    assert.equal(await Promise.race([started.promise, pending]), true, 'expected a Slack post');
    await check();
  } finally {
    release.resolve();
    await pending;
  }
}
async function testAlerts() {
  await db.query("truncate pg_temp.inventory_daily");
  const messages = [];
  const post = async text => { messages.push(text); };
  const restart = () => {
    delete require.cache[require.resolve('../src/lib/inventory-daily')];
    return require('../src/lib/inventory-daily').dailyTick;
  };
  const transient = new Date('2026-12-31T05:00:00Z');
  const before = new Date('2027-01-01T18:29:00Z');
  const after = new Date('2027-01-01T18:30:00Z');
  // Fail only the capture statement, with sensitive data that must never reach Slack.
  let fail = true;
  store.pool = {query(sql, args) {
    if (fail && sql.includes('insert into inventory_daily')) throw Error('IC-1 Private city ic-D123');
    return db.query(sql,args);
  }};
  const tick = restart();
  await tick(post,transient);
  await tick(post,transient);
  fail = false;
  await tick(post,transient);
  assert.deepEqual(messages,[]);
  fail = true;
  await tick(post,before);
  await restart()(post,before);
  assert.deepEqual(messages,[]);
  await restart()(post,before);
  await restart()(post,before);
  assert.equal(messages.length,1);
  assert.match(messages[0],/2027-01-01 .*IST.*missing/);
  const offline = async () => { throw Error('Slack unavailable'); };
  fail = false;
  await restart()(offline,before);
  await restart()(post,before); // already saved, recovery still owed
  await restart()(post,before);
  assert.equal(messages.length,2);
  assert.match(messages[1],/2027-01-01 .*IST.*available/);
  fail = true;
  await tick(post,after);
  await tick(post,after);
  await tick(offline,after);
  assert.equal(messages.length,2);
  await restart()(post,after);
  assert.equal(messages.length,3);
  assert.match(messages[2],/2027-01-02 .*IST.*missing/);
  fail = false;
  await tick(post,after);
  await restart()(post,after);
  assert.equal(messages.length,4);
  assert.match(messages[3],/2027-01-02 .*IST.*available/);

  // Separate module instances have independent running/savedDay guards.
  const first = restart(), second = restart();
  const now = new Date('2027-01-03T05:00:00Z');
  const state = async () => (await db.query(
    'select value from pg_temp.settings where key=$1', ['inventory_daily_alert:2027-01-03']
  )).rows[0]?.value;
  fail = true;
  await first(post,now);
  await second(post,now);
  assert.equal(messages.length,4);
  await duringDelivery(first,now,post,async () => {
    assert.match(messages[4],/2027-01-03 .*IST.*missing/);
    await second(post,now); // another failure cannot claim the same warning
    assert.equal(messages.length,5);
    fail = false;
    await second(post,now);
    assert.equal((await db.query("select 1 from pg_temp.inventory_daily where day='2027-01-03'")).rowCount,1);
    assert.equal(await state(),'sending-warning');
    assert.equal(messages.length,5, 'recovery must wait for warning delivery');
  });
  assert.equal(await state(),'warned');
  // The worker that saved must still retry even though the snapshot now exists.
  await duringDelivery(second,now,post,async () => {
    assert.match(messages[5],/2027-01-03 .*IST.*available/);
    await first(post,now);
    assert.equal(await state(),'sending-recovery');
    assert.equal(messages.length,6, 'only one recovery may be in flight');
  });
  assert.equal(await state(),'recovered');
  await restart()(post,now);
  assert.equal(messages.length,6);
  assert.doesNotMatch(messages.join(' '),/IC-1|Private city|ic-D123|Slack unavailable/);
  console.log('Daily alerts: transient failures, restart deduplication, overlapping deliveries, Slack retries, IST rollover and privacy passed');
}
async function test() {
  await db.connect();
  try {
    await db.query(`${temporaryTable('inventory_daily')}
      ${temporaryTable('"settings"')}
      create temporary table items (item_id text primary key, item_type text, current_hub text, status text);
      create temporary table hubs (hub_id text primary key, city text, name text);
      create temporary table events (unused text);
      insert into hubs values ('p','Pune','Hub A'),('b','','Bangalore'),('d','Private city','Demo');
      insert into items values ('IC-1','rig','p','in_stock'),('IC-2','rig','p','in_stock'),
        ('IC-3','rig','b','with_fo'),('001','', '', 'in_stock'), ('PB-1','power_bank','p','pending'),
        ('M-1','mobile','p','in_stock'),('ic-D123','rig','d','with_rsm')`);
    assert.match(await html(),/No snapshots saved/);
    const before = new Date('2026-12-28T18:29:59Z');
    const after = new Date('2026-12-28T18:30:00Z');
    assert(await captureDaily(before));
    await db.query(`update pg_temp.items set status='with_fo' where item_id='IC-1';
      update pg_temp.items set status='in_stock' where item_id='IC-3';
      delete from pg_temp.items where item_id='ic-D123';
      insert into pg_temp.items values ('IC-4','rig','b','in_stock');
      update pg_temp.hubs set city='New city' where hub_id='p'; delete from pg_temp.items where item_id='IC-2'`);
    assert.equal(await captureDaily(before),false);
    assert(await captureDaily(after));
    const {dates,report:latest} = await read();
    assert.deepEqual(dates,['2026-12-29','2026-12-28']);
    assert.equal(latest.total,6);
    assert.equal(latest.groups.find(g=>g.city==='New city' && g.type==='rig').status,'with_fo');
    const day=dates[1];
    assert.deepEqual(await savedInventoryDates(),dates);
    const dashboardRequest={day,format:'summary'};
    const file=await download(dashboardRequest);
    assert.equal(file.status,200);
    assert.equal(file.headers.get('content-disposition'),`attachment; filename="Inventory-Daily-Summary-${day}.xlsx"`);
    const book=readXlsx(Buffer.from(await file.arrayBuffer()));
    assert.deepEqual(book.map(s=>s.name),['Inventory','By city','By asset','By status ID','City - asset - status']);
    const [cover,cities,assets,statuses,groups]=book.map(s=>s.values);
    assert.equal(cover[0][0],'28 December 2026 · 23:59 IST');
    assert.match(cover[1][2],/28 Dec 2026, 23:59:59 IST/);
    assert.deepEqual(cover.slice(1).map(r=>r.slice(0,2)),[['All inventory','7'],['Total rigs','4'],['Demo rigs','1']]);
    assert.doesNotMatch(JSON.stringify(cover),/excluded from breakdowns|Grouped inventory/);
    assert.deepEqual(cities[0],['City','Mobiles','Power Banks','Rigs','SD cards','Items']);
    assert.deepEqual(cities[1],['Pune','1','1','2','0','4']);
    assert.deepEqual(assets[1],['Rigs','rig','4']);
    assert.deepEqual(statuses[1],['In stock','in_stock','1','0','2','1','4']);
    assert.deepEqual(cities.at(-2),['Demo rigs (count only)','0','0','1','0','1']);
    assert.deepEqual(statuses.at(-2),['Demo rigs (count only)','','0','0','1','0','1']);
    assert.deepEqual(cities.at(-1),['Total','1','1','4','1','7']);
    assert.deepEqual(statuses.at(-1),['Total','','1','1','4','1','7']);
    for (const sheet of [cities,assets,statuses,groups]) {
      assert.equal(sheet.at(-1).at(-1),'7');
      assert.equal(sheet.slice(1,-1).reduce((sum,r)=>sum+Number(r.at(-1)),0),7);
    }
    assert.deepEqual(groups.find(r=>r[0]==='Pune' && r[1]==='Rigs'),['Pune','Rigs','In stock','in_stock','2','2']);
    assert.deepEqual(groups.at(-2),['Demo rigs (count only)','Rigs','','','1','1']);
    assert.deepEqual(groups.at(-1),['Total','','','','4','7']);
    for (const sheet of [cities,statuses,groups]) {
      const rigs = sheet[0].indexOf('Rigs');
      assert.equal(sheet.at(-1)[rigs],cover[2][1]);
      assert.equal(sheet.slice(1,-1).reduce((sum,r)=>sum+Number(r[rigs]),0),Number(cover[2][1]));
    }
    assert.doesNotMatch(JSON.stringify(book),/Item ID|ic-D123|IC-1|Private city|with_rsm|New city/);
    assert.equal((await download({...dashboardRequest,day:'2026-12-01'})).status,404);
    assert.equal((await download({...dashboardRequest,city:'Pune'})).status,400);
    const mostRecent=await sheets({format:'summary'});
    assert.doesNotMatch(JSON.stringify(mostRecent),/Demo rigs/);
    assert.match(mostRecent[0][0][0],/29 December 2026/);
    assert.match(JSON.stringify(mostRecent[1]),/New city/);
    const pair={day:dates[0],compare:day};
    const {comparison}=await read(pair);
    assert.equal(comparison.from,day);
    assert.equal(comparison.to,dates[0]);
    assert.deepEqual(comparison.changes.map(c=>[c.id,c.change]),[
      ['IC-1','City and status changed'],['IC-2','Disappeared'],['IC-3','Status changed'],
      ['IC-4','Appeared'],['M-1','City changed'],['PB-1','City changed']]);
    assert.deepEqual((await read({...pair,city:'Pune',id:'ic-1'})).comparison.changes[0].after,
      {city:'New city',type:'rig',status:'with_fo'});
    assert.deepEqual((await read({...pair,city:'New city',status:'in_stock',type:'rig'})).comparison.changes,[]);
    const diff=await html({day,compare:dates[0]});
    assert.match(diff,/6 visible changes/);
    assert.match(diff,/IC-1.*City and status changed.*Pune.*New city/);
    for (const [change, ids] of Object.entries({
      appeared:['IC-4'], disappeared:['IC-2'], city:['IC-1','M-1','PB-1'], status:['IC-1','IC-3']
    })) {
      const selection={...pair,change};
      assert.deepEqual((await read(selection)).comparison.changes.map(c=>c.id),ids);
      assert.deepEqual((await sheets(selection))[0].slice(1).map(row=>row[0]),ids);
      const rendered=await html(selection);
      assert.match(rendered,new RegExp(`<h2>${ids.length} visible ${ids.length===1?'change':'changes'}</h2>`));
      assert.match(rendered,new RegExp(`<option value="${change}" selected`));
      assert.deepEqual([...rendered.matchAll(/<strong>([^<]+)<\/strong>/g)].map(m=>m[1]),ids);
    }
    for (const datesSelected of [pair,{day,compare:dates[0]}]) {
      const moves={...datesSelected,change:'city',type:'rig'};
      for (const [city, direction, opposite] of [['Pune','origin','destination'],['New city','destination','origin']]) {
        const selection={...moves,city};
        for (const choice of [undefined,'either','unknown',direction,opposite]) {
          const rendered=await html(choice ? {...selection,direction:choice} : selection);
          const selected=choice===direction || choice===opposite ? choice : 'either';
          assert.match(rendered,new RegExp(`<option value="${selected}" selected`));
          assert.equal(rendered.includes('by origin city'),selected==='destination' && city==='New city');
          assert.deepEqual([...rendered.matchAll(/<strong>([^<]+)<\/strong>/g)].map(m=>m[1]),choice===opposite ? [] : ['IC-1']);
        }
      }
      assert.match(await html({...moves,city:'Pune',direction:'origin',status:'with_fo'}),/No visible changes/);
      assert.match(await html({...moves,city:'Pune',direction:'destination',change:'status'}),/1 visible change.*IC-1/);
    }
    const narrowed={...pair,city:'Pune',type:'rig',status:'in_stock',id:'ic-1'};
    assert.match(await html({...narrowed,change:'status'}),/1 visible change.*IC-1.*City and status changed/);
    assert.match(await html({...narrowed,change:'disappeared'}),/No visible changes/);
    assert.match(await html({...pair,change:'unknown'}),/6 visible changes/);
    const single=await html({day,change:'city',direction:'origin'});
    assert.match(single,/7 items/);
    assert.doesNotMatch(single,/name="change"|change=city|name="direction"|direction=origin/);
    assert.doesNotMatch(diff,/ic-D123|Private city|with_rsm|001<\/strong>/);
    assert.match(diff,/Download Excel/);
    const response=await download(pair);
    assert.equal(response.headers.get('content-disposition'),`attachment; filename="Inventory-changes-${day}-to-${dates[0]}.xlsx"`);
    const exported=await sheets(pair);
    assert.equal(exported.length,1);
    const [changes]=exported;
    assert.deepEqual(changes.slice(1).map(row=>row.slice(0,2)),comparison.changes.map(c=>[c.id,c.change]));
    assert.deepEqual(changes[1],['IC-1','City and status changed',day,'Pune','In stock','Rigs',dates[0],'New city','With FO','Rigs']);
    assert.equal(changes[2][7],'Not present');
    assert.equal(changes[4][3],'Not present');
    assert.doesNotMatch(JSON.stringify(exported),/ic-D123|Private city|With RSM|Demo rigs/);
    assert.deepEqual(await sheets({day,compare:dates[0]}),exported);
    const selected={...pair,change:"city",city:'New city',direction:'destination',type:'rig',status:'with_fo',id:'ic-1'};
    const tree=await page({searchParams:Promise.resolve(selected)});
    const button=tree.props.children.flatMap(child=>child?.props?.children).find(child=>child?.props?.label==='Download Excel');
    const url=new URL(button.props.href,'https://example.test');
    assert.equal(url.pathname,'/api/inventory-status/daily');
    assert.deepEqual(Object.fromEntries(url.searchParams),selected);
    assert.deepEqual(await sheets(selected),[[changes[0],changes[1]]]);
    assert.deepEqual(await sheets({...pair,city:'Pune',id:'ic-1'}),[[changes[0],changes[1]]]);
    assert.deepEqual(await sheets({...pair,city:'New city',status:'in_stock',type:'rig'}),[[changes[0]]]);
    assert.deepEqual(await sheets({...pair,id:'ic-d'}),[[changes[0]]]);
    assert.deepEqual(await sheets({...selected,direction:'origin'}),[[changes[0]]]);
    assert.match(await html({...pair,id:'ic-d'}),/No visible changes/);
    assert.match(await html({day,compare:day}),/two different saved dates/);
    assert.doesNotMatch(await html({day,compare:day}),/Download Excel/);
    assert.equal((await download({day,compare:day})).status,400);
    for (const missing of [{day,compare:'2026-01-01'},{day:'2026-01-01',compare:day}]) {
      assert.match(await html(missing),/Cannot compare/);
      assert.doesNotMatch(await html(missing),/Download Excel/);
      assert.equal((await download(missing)).status,404);
      assert.equal((await read(missing)).comparison,null);
    }
    const {report:past}=await read({day});
    assert.equal(past.total,7);assert.equal(past.hidden,1);
    assert.deepEqual(past.cities,['Bangalore','No hub','Pune']);
    assert(!past.statuses.includes('with_rsm'));
    assert.equal((await read({day,type:'rig'})).report.total,4);
    assert.equal((await read({day,status:'in_stock'})).report.total,4);
    assert.equal((await read({day,city:'Pune'})).report.total,4);
    const filters={day,type:'rig',city:'Pune',status:'in_stock'};
    // Start on the older date so falling back to the latest snapshot cannot pass.
    const backFilters={...filters,id:'c-1'};
    const filteredDiff=await html({...backFilters,compare:dates[0],change:'status'});
    assert.match(filteredDiff,/1 visible change.*IC-1.*City and status changed/);
    const back=filteredDiff.match(/<a\b[^>]*href="([^"]+)"[^>]*>Back to ([^<]+)<\/a>/);
    assert.ok(back,'Expected a Back to date link');
    assert.equal(back[2],day);
    const target=new URL(back[1].replaceAll('&amp;','&'),'https://example.test');
    assert.equal(target.pathname,'/item-status/daily');
    assert.deepEqual([...target.searchParams].sort(),Object.entries(backFilters).sort());

    downloadHref=undefined;
    const returned=await html(Object.fromEntries(target.searchParams));
    assert.match(returned,/<h2>1 item<\/h2>/);
    assert.doesNotMatch(returned,/name="change"|visible changes?|Back to /);
    const rows=[...returned.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([row])=>
      [...row.matchAll(/<td>(.*?)<\/td>/gs)].map(([,cell])=>
        cell.replace(/<summary>View IDs<\/summary>/,'').replace(/<[^>]+>/g,''))).filter(row=>row.length);
    assert.deepEqual(rows,[['Pune','Rigs','In stock','1','IC-1']]);
    const [[city,asset,status,count,id]]=rows;
    assert.match(returned,/Download Excel/);
    assert.ok(downloadHref);
    const excel=new URL(downloadHref,'https://example.test');
    assert.equal(excel.pathname,'/api/inventory-status/daily');
    assert.deepEqual([...excel.searchParams].sort(),[...target.searchParams].sort());
    const [backSummary,backItems]=await sheets(excel.searchParams);
    const withoutTimestamp=row=>[row[0],...row.slice(2)];
    assert.deepEqual(backSummary.slice(1).map(withoutTimestamp),[
      [day,city,asset,status,count],[day,'Total','','',count]]);
    assert.deepEqual(backItems.slice(1).map(withoutTimestamp),[[day,city,asset,status,id]]);
    const group=(await read(filters)).report.groups;
    assert.equal(group.length,1);assert.deepEqual(group[0].ids,['IC-1','IC-2']);
    const shown=await html(filters);
    assert.match(shown,/In stock<code>in_stock<\/code><\/span><strong>2<\/strong>/);
    const overview=await html({day});
    assert.match(overview,/Pune<\/span><strong>4<\/strong>/);
    assert.match(overview,/Rigs<\/span><strong>3<\/strong>/);
    assert.match(overview,/In stock<code>in_stock<\/code><\/span><strong>4<\/strong>/);
    assert.doesNotMatch(overview,/ic-D123|Private city|with_rsm/);
    const drill = overview.match(/href="([^"]+)"[^>]*><span>Pune<\/span>/);
    assert(drill);
    const drillUrl = new URL(drill[1].replaceAll('&amp;','&'),'https://example.test');
    assert.equal(drillUrl.searchParams.get('day'),day);
    assert.equal(drillUrl.searchParams.get('city'),'Pune');
    assert.match(await html(Object.fromEntries(drillUrl.searchParams)),/<h2>4 items<\/h2>/);
    assert.match(shown,/View IDs/);assert.match(shown,/IC-1, IC-2/);assert.match(shown,/Download Excel/);
    assert.doesNotMatch(shown,/Private city|ic-D123|IC-3|PB-1|with_rsm/);
    assert.equal((await read({day,id:'IC-D'})).report.total,0);
    assert.equal((await download({day:'2026-01-01'})).status,404);
    const [summary,items]=await sheets({...filters,id:'ic-2'});
    assert.equal(items.length,2);assert.equal(items[1][5],'IC-2');assert.equal(items[1][0],day);
    assert.equal(summary[1][2],'Pune');assert.equal(summary[1][5],'1');
    user={...user,role:'admin'};
    const all=await sheets({day});
    assert.equal(all[0].at(-1)[5],'7');assert.equal(all[1].length,7);
    for (const category of ['City','Asset type','Item status']) {
      assert.equal(all[2].slice(1).filter(r=>r[2]===category).reduce((n,r)=>n+Number(r[5]),0),6);
    }
    assert.deepEqual(all[2].find(r=>r[4]==='in_stock').slice(2),['Item status','In stock','in_stock','4']);
    assert.doesNotMatch(JSON.stringify(all),/ic-D123|Private city|With RSM/);
    assert.deepEqual(await sheets(pair),exported);
    user={role:'admin', email:DEMO_RIG_VIEWER_EMAILS[0]};
    const permitted=await sheets(dashboardRequest);
    assert.deepEqual(permitted[0][2].slice(0,2),['Total rigs','4']);
    assert.equal(permitted[1].at(-1).at(-1),'7');
    assert.deepEqual(permitted[2][1],['Rigs','rig','4']);
    assert.deepEqual(permitted[4].at(-1).slice(-2),['4','7']);
    assert.doesNotMatch(JSON.stringify(permitted),/Demo rigs \(count only\)/);
    assert.match(JSON.stringify(permitted[4]),/Private city/);
    assert.doesNotMatch(JSON.stringify(permitted),/ic-D123/);
    assert.match(await html(pair),/ic-D123.*Disappeared.*Private city/);
    const [demo]=await sheets({...pair,id:'ic-d'});
    assert.deepEqual(demo[1].slice(0,8),['ic-D123','Disappeared',day,'Private city','With RSM','Rigs',dates[0],'Not present']);
    assert.equal((await read({day})).report.hidden,0);
    assert.match(JSON.stringify(await sheets({day})),/ic-D123/);
    user={role:'rsm'};
    await assert.rejects(download(dashboardRequest),/denied/);
    await assert.rejects(download(pair),/denied/);
    await assert.rejects(html(),/denied/);await assert.rejects(download(),/denied/);
    user={role:'internal'};
    await db.query('delete from pg_temp.items');
    assert(await captureDaily(new Date('2026-12-30T05:00:00Z')));
    assert.equal((await read()).report.total,0);
    const empty={day:dates[0],compare:'2026-12-30'};
    const removed=(await read(empty)).comparison.changes;
    assert.equal(removed.length,6);
    assert(removed.every(c=>c.change==='Disappeared'));
    assert.match(await html(empty),/Disappeared/);
    assert.match(await html(),/No items match/);

    // Two rigs trade cities and a temporary third rig appears in Pune.
    // Three Mumbai rigs miss the middle snapshot: IC-8 returns unchanged, IC-9 changes status, IC-T changes city.
    await db.query(`update pg_temp.hubs set city='Pune' where hub_id='p';
      insert into pg_temp.hubs values ('m','Mumbai','Hub M');
      insert into pg_temp.items values ('IC-5','rig','p','in_stock'),('IC-6','rig','b','in_stock'),
        ('IC-8','rig','m','in_stock'),('IC-9','rig','m','in_stock'),('IC-T','rig','m','in_stock')`);
    assert(await captureDaily(new Date('2026-12-31T05:00:00Z')));
    await db.query(`delete from pg_temp.items where item_id in ('IC-8','IC-9','IC-T');
      update pg_temp.items set current_hub=case current_hub when 'p' then 'b' else 'p' end;
      insert into pg_temp.items values ('IC-7','rig','p','in_stock')`);
    assert(await captureDaily(new Date('2027-01-01T05:00:00Z')));
    for (const [day,compare] of [['2027-01-01','2026-12-31'],['2026-12-31','2027-01-01']]) {
      for (const [direction,ids] of Object.entries({
        either:['IC-5','IC-6'], origin:['IC-5'], destination:['IC-6']
      })) {
        const selection={day,compare,change:'city',city:'Pune',direction};
        assert.deepEqual((await read(selection)).comparison.changes.map(c=>c.id),ids);
        const rendered=await html(selection);
        assert.deepEqual([...rendered.matchAll(/<strong>([^<]+)<\/strong>/g)].map(m=>m[1]),ids);
        assert.deepEqual((await sheets(selection))[0].slice(1).map(row=>row[0]),ids);
      }
    }
    // Of the two rigs trading cities, only IC-6 changes status on returning home.
    await db.query(`update pg_temp.items set current_hub='p' where item_id='IC-5';
      update pg_temp.items set current_hub='b', status='with_fo' where item_id='IC-6';
      delete from pg_temp.items where item_id='IC-7';
      insert into pg_temp.items values ('IC-8','rig','m','in_stock'),('IC-9','rig','m','with_fo'),('IC-T','rig','p','in_stock')`);
    assert(await captureDaily(new Date('2027-01-02T05:00:00Z')));
    // IC-7 exists only in the middle snapshot.
    for (const [compare,day,expected] of [
      ['2026-12-31','2027-01-01',[['IC-5','City changed'],['IC-6','City changed'],['IC-7','Appeared'],['IC-8','Disappeared'],['IC-9','Disappeared'],['IC-T','Disappeared']]],
      ['2027-01-01','2027-01-02',[['IC-5','City changed'],['IC-6','City and status changed'],['IC-7','Disappeared'],['IC-8','Appeared'],['IC-9','Appeared'],['IC-T','Appeared']]],
      ['2026-12-31','2027-01-02',[['IC-6','Status changed'],['IC-9','Status changed'],['IC-T','City changed']]]
    ]) {
      const rendered=await html({day,compare});
      const rows=[...rendered.matchAll(/<strong>([^<]+)<\/strong><\/td><td>([^<]+)<\/td>/g)];
      assert.deepEqual(rows.map(m=>[m[1],m[2]]),expected);
      assert.deepEqual((await sheets({day,compare}))[0].slice(1).map(row=>row.slice(0,2)),expected);
    }
    const present=['Mumbai','In stock','Rigs'];
    const absent=['Not present','',''];
    for (const [compare,day,label,from,to] of [
      ['2026-12-31','2027-01-01','Disappeared',present,absent],
      ['2027-01-01','2027-01-02','Appeared',absent,present]
    ]) {
      const selection={day,compare,id:'IC-8'};
      const rendered=await html(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.ok(rendered.includes(`<strong>IC-8</strong></td><td>${label}</td>`));
      assert.ok(rendered.includes(`data-label="Before">${from.filter(Boolean).join(' · ')}</td>`));
      assert.ok(rendered.includes(`data-label="After">${to.filter(Boolean).join(' · ')}</td>`));
      // The workbook reader omits trailing blank cells.
      assert.deepEqual(await sheets(selection),[[changes[0],
        ['IC-8',label,compare,...from,day,...to.filter(Boolean)]]]);
    }
    const gap={compare:'2026-12-31',day:'2027-01-02',id:'IC-8'};
    const changedAfterGap={...gap,id:'IC-9'};
    const statusOnly={...changedAfterGap,change:'status'};
    const returnedPage=await html(statusOnly);
    assert.match(returnedPage,/<h2>1 visible change<\/h2>/);
    assert.match(returnedPage,/<strong>IC-9<\/strong><\/td><td>Status changed<\/td>/);
    assert.match(returnedPage,/data-label="Before">Mumbai · In stock · Rigs<\/td>/);
    assert.match(returnedPage,/data-label="After">Mumbai · With FO · Rigs<\/td>/);
    assert.deepEqual(await sheets(statusOnly),[[changes[0],
      ['IC-9','Status changed',gap.compare,...present,gap.day,'Mumbai','With FO','Rigs']]]);
    for (const selection of [gap,{...gap,change:'appeared'},{...gap,change:'disappeared'},
      {...changedAfterGap,change:'appeared'},{...changedAfterGap,change:'city',city:'Mumbai',direction:'destination'}]) {
      const rendered=await html(selection);
      assert.match(rendered,/<h2>0 visible changes<\/h2>/);
      assert.match(rendered,/No visible changes/);
      assert.doesNotMatch(rendered,/<strong>IC-[89]<\/strong>/);
      assert.deepEqual(await sheets(selection),[[changes[0]]]);
    }
    const transfer={...gap,id:'IC-T'};
    for (const selection of [transfer,{...transfer,change:'city'}]) {
      const rendered=await html(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.match(rendered,/<strong>IC-T<\/strong><\/td><td>City changed<\/td>/);
      assert.match(rendered,/data-label="Before">Mumbai · In stock · Rigs<\/td>/);
      assert.match(rendered,/data-label="After">Pune · In stock · Rigs<\/td>/);
      assert.deepEqual(await sheets(selection),[[changes[0],
        ['IC-T','City changed',transfer.compare,'Mumbai','In stock','Rigs',transfer.day,'Pune','In stock','Rigs']]]);
    }
    const arrival={...transfer,change:'appeared'};
    assert.match(await html(arrival),/<h2>0 visible changes<\/h2>/);
    assert.deepEqual(await sheets(arrival),[[changes[0]]]);
    const trip={id:'IC-5',change:'city'};
    for (const [compare,day,from,to] of [
      ['2026-12-31','2027-01-01','Pune','Bangalore'],
      ['2027-01-01','2027-01-02','Bangalore','Pune']
    ]) {
      const selection={...trip,day,compare};
      const rendered=await html(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.match(rendered,/<strong>IC-5<\/strong><\/td><td>City changed<\/td>/);
      assert.ok(rendered.includes(`data-label="Before">${from} · In stock · Rigs</td>`));
      assert.ok(rendered.includes(`data-label="After">${to} · In stock · Rigs</td>`));
      assert.deepEqual(await sheets(selection),[[changes[0],
        ['IC-5','City changed',compare,from,'In stock','Rigs',day,to,'In stock','Rigs']]]);
    }
    const roundTrip={...trip,day:'2027-01-02',compare:'2026-12-31'};
    const net=await html(roundTrip);
    assert.match(net,/<h2>0 visible changes<\/h2>/);
    assert.match(net,/No visible changes/);
    assert.doesNotMatch(net,/<strong>IC-5<\/strong>/);
    assert.deepEqual(await sheets(roundTrip),[[changes[0]]]);

    const home={day:roundTrip.day,compare:roundTrip.compare,id:'IC-6'};
    async function checkHomeStatus(selection) {
      const rendered=await html(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.match(rendered,/<strong>IC-6<\/strong><\/td><td>Status changed<\/td>/);
      assert.match(rendered,/data-label="Before">Bangalore · In stock · Rigs<\/td>/);
      assert.match(rendered,/data-label="After">Bangalore · With FO · Rigs<\/td>/);
      assert.deepEqual(await sheets(selection),[[changes[0],
        ['IC-6','Status changed',home.compare,'Bangalore','In stock','Rigs',home.day,'Bangalore','With FO','Rigs']]]);
    }
    async function checkNoHomeChange(selection) {
      const rendered=await html(selection);
      assert.match(rendered,/<h2>0 visible changes<\/h2>/);
      assert.match(rendered,/No visible changes/);
      assert.doesNotMatch(rendered,/<strong>IC-6<\/strong>/);
      assert.deepEqual(await sheets(selection),[[changes[0]]]);
    }
    const homeStatus={...home,change:'status'};
    await checkHomeStatus(home);
    await checkHomeStatus(homeStatus);
    // Pune was only a stopover, even when the final status matches.
    for (const selection of [homeStatus,{...homeStatus,status:'with_fo'}]) {
      await checkNoHomeChange({...selection,city:'Pune'});
      await checkHomeStatus({...selection,city:'Bangalore'});
    }
    await checkNoHomeChange({...home,change:'city'});

    // Move two Pune items, one Bangalore item and a private demo rig into the same city.
    await db.query(`delete from pg_temp.items;
      update pg_temp.hubs set city='New city' where hub_id='p';
      insert into pg_temp.items values ('IC-1','rig','p','with_fo'),('M-1','mobile','p','in_stock'),
      ('IC-3','rig','p','in_stock'),('ic-D123','rig','p','with_rsm'),('IC-6','rig','b','in_stock')`);
    assert(await captureDaily(new Date('2027-01-03T05:00:00Z')));
    // IC-6 moved from Pune to Bangalore, but was with an FO only on Jan 2.
    const move={id:'IC-6',compare:'2027-01-01',day:'2027-01-03'};
    for (const [compare,day,label,from,before,to,after] of [
      ['2027-01-01','2027-01-02','City and status changed','Pune','In stock','Bangalore','With FO'],
      ['2027-01-02','2027-01-03','Status changed','Bangalore','With FO','Bangalore','In stock']
    ]) {
      const selection={id:'IC-6',compare,day,status:'with_fo'};
      const rendered=await html(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.ok(rendered.includes(`<strong>IC-6</strong></td><td>${label}</td>`));
      assert.ok(rendered.includes(`data-label="Before">${from} · ${before} · Rigs</td>`));
      assert.ok(rendered.includes(`data-label="After">${to} · ${after} · Rigs</td>`));
      assert.deepEqual(await sheets(selection),[[changes[0],
        ['IC-6',label,compare,from,before,'Rigs',day,to,after,'Rigs']]]);
    }
    async function renderMove(selection) {
      downloadHref=undefined;
      const rendered=await html(selection);
      assert.ok(downloadHref,'Missing move report download');
      const url=new URL(downloadHref,'https://example.test');
      assert.equal(url.pathname,'/api/inventory-status/daily');
      for (const [key,value] of Object.entries(selection)) {
        assert.deepEqual(url.searchParams.getAll(key),[value],`Move download filter: ${key}`);
      }
      return {rendered,workbook:await sheets(url.searchParams)};
    }
    for (const selection of [move,{...move,change:'city'},{...move,status:'in_stock'}]) {
      const {rendered,workbook}=await renderMove(selection);
      assert.match(rendered,/<h2>1 visible change<\/h2>/);
      assert.match(rendered,/<strong>IC-6<\/strong><\/td><td>City changed<\/td>/);
      assert.match(rendered,/data-label="Before">Pune · In stock · Rigs<\/td>/);
      assert.match(rendered,/data-label="After">Bangalore · In stock · Rigs<\/td>/);
      assert.deepEqual(workbook,[[changes[0],
        ['IC-6','City changed',move.compare,'Pune','In stock','Rigs',move.day,'Bangalore','In stock','Rigs']]]);
    }
    for (const selection of [{...move,change:'status'},{...move,status:'with_fo'}]) {
      const {rendered,workbook}=await renderMove(selection);
      assert.match(rendered,/<h2>0 visible changes<\/h2>/);
      assert.match(rendered,/No visible changes/);
      assert.doesNotMatch(rendered,/<strong>IC-6<\/strong>/);
      assert.deepEqual(workbook,[[changes[0]]]);
    }

    const incoming={day,compare:'2027-01-03',city:'New city',change:'city',direction:'destination'};
    async function checkOrigins(selection,expected) {
      const rendered=await html(selection);
      const counts=[...rendered.matchAll(/<dt>([^<]+)<\/dt><dd>(\d+)<\/dd>/g)].map(m=>[m[1],Number(m[2])]);
      assert.deepEqual(counts,expected);
      const total=counts.reduce((sum,[,count])=>sum+count,0);
      assert.equal(total,rendered.match(/<tbody>.*?<\/tbody>/)?.[0].match(/<tr>/g)?.length ?? 0);
      return rendered;
    }
    const arrivals=await checkOrigins(incoming,[['Bangalore',1],['Pune',2]]);
    assert.match(arrivals,/3 visible changes.*Incoming items to New city by origin city/);
    assert.doesNotMatch(arrivals,/Private city|ic-D123|with_rsm/);
    await checkOrigins({...incoming,type:'rig'},[['Bangalore',1],['Pune',1]]);
    await checkOrigins({...incoming,status:'with_fo'},[['Pune',1]]);
    await checkOrigins({...incoming,id:'ic-3'},[['Bangalore',1]]);
    assert.doesNotMatch(await checkOrigins({...incoming,id:'ic-d'},[]),/by origin city|Private city|ic-D123/);
    assert.doesNotMatch(await html({...incoming,city:''}),/by origin city/);
    user={role:'admin',email:DEMO_RIG_VIEWER_EMAILS[0]};
    await checkOrigins(incoming,[['Bangalore',1],['Private city',1],['Pune',2]]);
    await testAlerts();
    // The server was offline between saves: no failed attempts or notices.
    await db.query('truncate pg_temp.inventory_daily');
    await captureDaily(new Date('2027-12-29T18:30:00Z'));
    await captureDaily(new Date('2027-12-30T18:30:00Z'));
    assert.doesNotMatch(await html(), /Missing snapshots/);
    // Move a visible rig and the demo rig across the first gap; change status across the second.
    await db.query(`update pg_temp.items set current_hub='b' where item_id='IC-1';
      update pg_temp.items set current_hub='d' where item_id='ic-D123'`);
    await captureDaily(new Date('2028-01-03T18:30:00Z'));
    await db.query(`update pg_temp.items set status='with_fo' where item_id='IC-3'`);
    await captureDaily(new Date('2028-01-05T18:30:00Z'));
    const warning = /Full history · <strong>Missing snapshots \(IST\):<\/strong> 2028-01-05; 2028-01-01 to 2028-01-03\./;
    assert.match(await html(), warning);
    assert.match(await html({compare:'2027-12-31',id:'no-match'}), warning);
    const span = {compare:'2027-12-31',day:'2028-01-06',id:'no-match'};
    const coverageHeader = ['Missing snapshots (IST)'];
    const missingRange = ['2028-01-01 to 2028-01-03'];
    const covered = [[changes[0]],[coverageHeader,['2028-01-05'],missingRange]];
    const workbook = readXlsx(Buffer.from(await (await download(span)).arrayBuffer()));
    assert.deepEqual(workbook.map(s=>s.name),['2027-12-31 to 2028-01-06','Coverage']);
    assert.deepEqual(workbook.map(s=>s.values),covered);
    async function checkCoverage(selection, expected) {
      const rendered = await html(selection);
      assert.match(rendered,warning);
      const excel = await sheets(selection);
      assert.deepEqual(excel,expected);
      const ranges = excel[1]?.slice(1).flat() ?? [];
      const notice = rendered.match(/Missing snapshots in this comparison \(IST\):<\/strong> ([^<]+)\.<\/p>/);
      assert.equal(notice?.[1],ranges.length ? ranges.join('; ') : undefined);
      assert.equal(rendered.includes('No snapshots are missing in this comparison.'),!ranges.length);
      return rendered;
    }
    await checkCoverage(span,covered);
    await checkCoverage({...span,day:span.compare,compare:span.day},covered);
    await checkCoverage({...span,day:'2028-01-04'},[[changes[0]],[coverageHeader,missingRange]]);
    await checkCoverage({...span,compare:'2028-01-04'},[[changes[0]],[coverageHeader,['2028-01-05']]]);
    const filteredGap = {...span,day:'2028-01-04',id:'IC-1'};
    const gapPage = await checkCoverage(filteredGap,[
      [changes[0],['IC-1','City changed',filteredGap.compare,'New city','With FO','Rigs',
        filteredGap.day,'Bangalore','With FO','Rigs']],
      [coverageHeader,missingRange]
    ]);
    assert.match(gapPage,/<h2>1 visible change<\/h2>/);
    assert.match(gapPage,/<tbody><tr><td><strong>IC-1<\/strong><\/td><td>City changed<\/td><td data-label="Before">New city · With FO · Rigs<\/td><td data-label="After">Bangalore · With FO · Rigs<\/td><\/tr><\/tbody>/);
    const adjacent = {...span,day:'2027-12-30'};
    await checkCoverage(adjacent,[[changes[0]]]);
    for (const selection of [{day:span.day},{...span,compare:span.day},{...span,compare:'2028-01-05'}]) {
      assert.doesNotMatch(await html(selection),/in this comparison/);
    }
    assert.equal((await sheets({day:span.day})).length,3);
    const admin = user;
    const range = {compare:span.compare,day:span.day};
    const moved = ['IC-1','City changed',range.compare,'New city','With FO','Rigs',range.day,'Bangalore','With FO','Rigs'];
    const updated = ['IC-3','Status changed',range.compare,'New city','In stock','Rigs',range.day,'New city','With FO','Rigs'];
    const privateMove = ['ic-D123','City changed',range.compare,'New city','With RSM','Rigs',range.day,'Private city','With RSM','Rigs'];
    // Even for a demo viewer, Coverage must contain only the missing dates.
    assert.deepEqual(await sheets(range),[[changes[0],moved,updated,privateMove],covered[1]]);
    user={role:'admin'};
    assert.deepEqual(await sheets(range),[[changes[0],moved,updated],covered[1]]);
    assert.deepEqual(await sheets({...range,change:'city'}),[[changes[0],moved],covered[1]]);
    assert.deepEqual(await sheets({...range,change:'status'}),[[changes[0],updated],covered[1]]);
    for (user of [{role:'im'}, {role:'internal'}, {role:'admin',viewOnly:true}]) {
      assert.doesNotMatch(await html(), /Missing snapshots/);
      for (const selection of [span,adjacent]) {
        assert.doesNotMatch(await html(selection), /Full history|Missing snapshots|in this comparison/);
      }
      assert.deepEqual(await sheets(span),[[changes[0]]]);
      assert.deepEqual(await sheets(range),[[changes[0],moved,updated]]);
    }
    user = admin;
    // Restore Jan 2 IST and then the remaining dates in the same process.
    await captureDaily(new Date('2028-01-02T00:00:00+05:30'));
    const split = await html();
    assert.doesNotMatch(split, /<details\b[^>]*>(?:(?!<\/details>).)*Full history/s);
    assert.match(split, /Missing snapshots \(IST\):<\/strong> 2028-01-05; 2028-01-03; 2028-01-01\./);
    assert.doesNotMatch(split, warning);
    for (const day of ['01','03','05']) {
      await captureDaily(new Date(`2028-01-${day}T00:00:00+05:30`));
    }
    const restored = await html();
    assert.match(restored, /<option[^>]*>2028-01-02<\/option>/);
    assert.doesNotMatch(restored, /Missing snapshots/);
    // Four gaps, including a multi-day gap: count ranges, not missing days.
    for (const day of ['08','10','12','16']) {
      await captureDaily(new Date(`2028-01-${day}T00:00:00+05:30`));
    }
    const longSpan = {compare:'2028-01-06',day:'2028-01-16'};
    const ranges = ['2028-01-13 to 2028-01-15','2028-01-11','2028-01-09','2028-01-07'];
    const itemFilters = {id:'IC-1 & 2',city:'New city',type:'rig',status:'with_fo'};
    const exact = {compare:'2028-01-10',day:'2028-01-12'};
    const reversed = {...itemFilters,compare:exact.day,day:exact.compare};
    for (const selection of [{},longSpan,adjacent,{...itemFilters,day:longSpan.day},exact,reversed]) {
      const rendered = await html(selection);
      const history = rendered.match(/<details\b([^>]*)>(<summary>Full history.*?)<\/details>/s);
      assert.ok(history);
      assert.doesNotMatch(history[1], /\bopen\b/);
      assert.match(history[2], /^<summary>Full history · Missing snapshots \(IST\): 4 gaps<\/summary>/);
      const links = [...history[2].matchAll(/<li>([^<]+) · <a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a><\/li>/g)];
      assert.deepEqual(links.map(m=>m[1]),ranges);
      const current = links.filter(m=>m[0].includes('aria-current="true"')).map(m=>m[1]);
      assert.deepEqual(current, selection === exact || selection === reversed ? ['2028-01-11'] : []);
      const bounds = [['12','16'],['10','12'],['08','10'],['06','08']];
      for (const [i,[, ,href,text]] of links.entries()) {
        const [compare,day] = bounds[i].map(d=>`2028-01-${d}`);
        const target = new URL(href.replaceAll('&amp;','&'),'https://example.test');
        assert.equal(target.pathname,'/item-status/daily');
        assert.equal(text,`Compare ${compare} → ${day}`);
        const {city,type,status,id} = dailyFilters(new URLSearchParams(selection));
        assert.deepEqual([...target.searchParams].sort(),Object.entries({city,type,status,id,compare,day}).sort());
      }
      const visible = rendered.replace(history[0],'');
      if (selection === longSpan) {
        assert.ok(visible.includes(`Missing snapshots in this comparison (IST):</strong> ${ranges.join('; ')}.`));
      } else {
        assert.doesNotMatch(visible,/2028-01-13/);
        assert.equal(visible.includes('No snapshots are missing in this comparison.'),selection === adjacent);
      }
    }
    for (user of [{role:'im'}, {role:'internal'}, {role:'admin',viewOnly:true}]) {
      assert.doesNotMatch(await html(longSpan), /Full history|Missing snapshots|4 gaps|2028-01-13|in this comparison|Compare 2028-/);
    }
    // Fill one isolated gap without restarting: three ranges should be inline again.
    user = admin;
    await captureDaily(new Date('2028-01-09T00:00:00+05:30'));
    const inlineHistory = await html(longSpan);
    assert.match(inlineHistory, /<p role="status"[^>]*>Full history · <strong>Missing snapshots \(IST\):<\/strong> 2028-01-13 to 2028-01-15; 2028-01-11; 2028-01-07\.<\/p>/);
    assert.doesNotMatch(inlineHistory, /<details\b[^>]*>(?:(?!<\/details>).)*Full history|\b\d+ gaps\b/s);

    // Follow the actual New Year gap link. The latest save undoes the move,
    // so falling back to it cannot produce the expected comparison.
    user = admin;
    await captureDaily(new Date('2028-12-30T00:00:00+05:30'));
    await db.query(`update pg_temp.items set current_hub='p' where item_id='IC-1';
      update pg_temp.items set status='in_stock' where item_id='IC-3'`);
    await captureDaily(new Date('2029-01-02T00:00:00+05:30'));
    await db.query(`update pg_temp.items set current_hub='b' where item_id='IC-1'`);
    await captureDaily(new Date('2029-01-03T00:00:00+05:30'));
    const history = (await html()).match(/<details\b[^>]*><summary>Full history.*?<\/details>/s);
    assert.ok(history);
    const link = history[0].match(/<li>2028-12-31 to 2029-01-01 · <a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a><\/li>/);
    assert.ok(link);
    assert.equal(link[2],'Compare 2028-12-30 → 2029-01-02');
    const newYearUrl = new URL(link[1].replaceAll('&amp;','&'),'https://example.test');
    assert.equal(newYearUrl.pathname,'/item-status/daily');
    assert.deepEqual(newYearUrl.searchParams.getAll('compare'),['2028-12-30']);
    assert.deepEqual(newYearUrl.searchParams.getAll('day'),['2029-01-02']);
    downloadHref = undefined;
    const newYearPage = await html(Object.fromEntries(newYearUrl.searchParams));
    assert.match(newYearPage,/<select name="compare">(?:<option[^>]*>[^<]*<\/option>)*<option selected="">2028-12-30<\/option>/);
    assert.match(newYearPage,/<select name="day">(?:<option[^>]*>[^<]*<\/option>)*<option selected="">2029-01-02<\/option>/);
    assert.match(newYearPage,/<th>Before · 2028-12-30<\/th><th>After · 2029-01-02<\/th>/);
    assert.match(newYearPage,/<h2>2 visible changes<\/h2>/);
    assert.match(newYearPage,/<strong>IC-1<\/strong><\/td><td>City changed<\/td><td data-label="Before">Bangalore · With FO · Rigs<\/td><td data-label="After">New city · With FO · Rigs<\/td>/);
    assert.match(newYearPage,/<strong>IC-3<\/strong><\/td><td>Status changed<\/td><td data-label="Before">New city · With FO · Rigs<\/td><td data-label="After">New city · In stock · Rigs<\/td>/);
    assert.ok(downloadHref,'Missing New Year comparison download');
    const newYearExcel = new URL(downloadHref,newYearUrl);
    assert.equal(newYearExcel.pathname,'/api/inventory-status/daily');
    for (const key of ['compare','day']) {
      assert.deepEqual(newYearExcel.searchParams.getAll(key),newYearUrl.searchParams.getAll(key));
    }
    // Both dates exist. Fail the snapshot read after the date list succeeds,
    // then retry the identical link against the real temporary tables.
    const workingPool = store.pool;
    let readFailed = false;
    try {
      store.pool = {async query(sql, args) {
        if (/select\b.*groups_json\b.*from inventory_daily/is.test(sql)) {
          readFailed = true;
          throw Error('private-snapshot-read-error: IC-1');
        }
        return workingPool.query(sql,args);
      }};
      const unavailable = await GET(new Request(newYearExcel));
      assert.ok(readFailed,'Expected the comparison snapshot read to fail');
      assert.equal(unavailable.status,503);
      assert.equal(unavailable.headers.has('content-disposition'),false);
      assert.doesNotMatch(JSON.stringify([...unavailable.headers]),/private-snapshot-read-error|IC-1/);
      assert.equal(await unavailable.text(),'Could not prepare the snapshot download.');
    } finally {
      store.pool = workingPool;
    }
    async function downloadNewYear() {
      const response = await GET(new Request(newYearExcel));
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-disposition'),
        'attachment; filename="Inventory-changes-2028-12-30-to-2029-01-02.xlsx"');
      assert.match(response.headers.get('cache-control'),/no-store/);
      return readXlsx(Buffer.from(await response.arrayBuffer()));
    }
    const newYearWorkbook = await downloadNewYear();
    assert.deepEqual(newYearWorkbook.map(s=>s.name),['2028-12-30 to 2029-01-02','Coverage']);
    assert.deepEqual(newYearWorkbook.map(s=>s.values),[
      [changes[0],
        ['IC-1','City changed','2028-12-30','Bangalore','With FO','Rigs','2029-01-02','New city','With FO','Rigs'],
        ['IC-3','Status changed','2028-12-30','New city','With FO','Rigs','2029-01-02','New city','In stock','Rigs']],
      [coverageHeader,['2028-12-31 to 2029-01-01']]
    ]);
    // Keep the saved URL fixed: only the current access determines Coverage.
    user = {...admin,viewOnly:true};
    assert.deepEqual(await downloadNewYear(),[newYearWorkbook[0]]);
    user = admin;
    assert.deepEqual(await downloadNewYear(),newYearWorkbook);

    // Replay the working link with each endpoint missing in turn. The newer
    // January 3 save must not substitute for either selected snapshot.
    for (const key of ['day','compare']) {
      await db.query('BEGIN');
      try {
        const removed = await db.query('delete from pg_temp.inventory_daily where day=$1',
          [newYearExcel.searchParams.get(key)]);
        assert.equal(removed.rowCount,1);
        const stale = await GET(new Request(newYearExcel));
        assert.equal(stale.status,404,`Stale comparison download with missing ${key}`);
        assert.equal(stale.headers.has('content-disposition'),false);
        assert.equal(await stale.text(),'Snapshot not found');
      } finally {
        await db.query('ROLLBACK');
      }
    }

    // Keep the other gaps so full history renders links, not the inline warning.
    for (const date of ['2032-02-28','2032-03-01','2033-02-28','2033-03-01']) {
      assert(await captureDaily(new Date(`${date}T00:00:00+05:30`)));
    }
    const febHistory = (await html()).match(/<details\b[^>]*><summary>Full history.*?<\/details>/s);
    assert.ok(febHistory);
    const leapLink = febHistory[0].match(/<li\b[^>]*>2032-02-29 · <a\b[^>]*href="([^"]+)"[^>]*>Compare 2032-02-28 → 2032-03-01<\/a><\/li>/);
    assert.ok(leapLink);
    const leapUrl = new URL(leapLink[1].replaceAll('&amp;','&'),'https://example.test');
    assert.equal(leapUrl.pathname,'/item-status/daily');
    assert.deepEqual(leapUrl.searchParams.getAll('compare'),['2032-02-28']);
    assert.deepEqual(leapUrl.searchParams.getAll('day'),['2032-03-01']);
    const leapPage = await html(Object.fromEntries(leapUrl.searchParams));
    assert.match(leapPage,/2032-02-28 → 2032-03-01 \(IST\)/);
    assert.match(leapPage,/Missing snapshots in this comparison \(IST\):<\/strong> 2032-02-29\.<\/p>/);
    assert.doesNotMatch(leapPage,/No snapshots are missing in this comparison/);

    assert.doesNotMatch(febHistory[0],/2033-02-29|Compare 2033-02-28 → 2033-03-01/);
    const nonLeapPage = await html({compare:'2033-02-28',day:'2033-03-01'});
    assert.match(nonLeapPage,/2033-02-28 → 2033-03-01 \(IST\)/);
    assert.match(nonLeapPage,/No snapshots are missing in this comparison\./);
    assert.doesNotMatch(nonLeapPage,/Missing snapshots in this comparison/);
    console.log('Daily Summary: IST dates, leap-day gaps, restart deduplication, historical groups, filters, rendered page, Excel and privacy passed');
  } finally {await db.end();}
}
test().catch(err=>{console.error(err);process.exitCode=1;});
