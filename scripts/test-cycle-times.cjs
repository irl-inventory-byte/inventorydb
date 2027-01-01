// node --import tsx scripts/test-cycle-times.cjs
const assert = require('node:assert/strict');
const {createElement} = require('react');
const {renderToStaticMarkup} = require('react-dom/server');
require.extensions['.css'] = m => m.exports = {};
const {cycleTimes} = require('../src/app/qc-tracker/cycle-times');
const {default:CycleTimes, StageTable} = require('../src/app/qc-tracker/CycleTimes');
const stamp = m => new Date(Date.UTC(2026,11,28,9,m)).toISOString();
const sample = {rigs:'1',created_at:stamp(-454), report_at:stamp(0),reported_at:stamp(0),prep_at:stamp(-8),ready_at:stamp(0),hand_at:stamp(7),issued_at:stamp(7),exit_at:stamp(95)};
const render = rows => renderToStaticMarkup(createElement(CycleTimes,{data:cycleTimes(rows)}));
const markup = render([{...sample,issued_at:stamp(8),exit_at:stamp(96)}]);
assert.doesNotMatch(markup,/Time calculation|Median|90th percentile|>Average<\/button>/);
for (const text of ['7h 34m 00s','8m 00s','1m 00s','7m 00s','1h 28m 00s','Stage comparison','Checkout only','All stages']) assert(markup.includes(text),text);
assert.match(render([{...sample,cancel_at:stamp(1)}]),/No non-cancelled/);
const data=cycleTimes([{...sample,ready_at:stamp(-1)},{...sample,ready_at:stamp(2)},{...sample,ready_at:stamp(40)},{...sample,rigs:'0'},{...sample,ready_at:''},{...sample,cancel_at:stamp(2)}]);
assert.deepEqual(data.wait,{count:3,average:14,median:2,p90:40});
assert.equal(data.readyOnArrival,1);
assert.equal(data.checkout.count,5);
assert.equal(cycleTimes([{...sample,exit_at:''}]).clear.average,null);
console.log('Cycle times and rendered summaries passed');
assert.match(markup,/<table[^>]+aria-label="Average time by stage"/);
assert.doesNotMatch(markup,/height:[\d.]+%/);
const comparison = (data,all) => renderToStaticMarkup(createElement(StageTable,{data,all}));
const mixed = {...data,lead:{average:430.6,count:210},prep:{average:263/60,count:65},wait:{average:4/60,count:165}};
const panel = renderToStaticMarkup(createElement(CycleTimes,{data:mixed})).split('<article')[2].split('</article>')[0];
assert.match(panel,/Rig preparation[^]*?<strong>4s<\/strong><small>165 tickets<\/small><span>FO arrived → rigs ready<\/span>/);
assert.match(panel,/FO waiting for rigs<\/span><b>4m 23s<\/b>[^]*?Ready on arrival<\/span><b>1 of 165<\/b>/);
const full = comparison(mixed,true);
assert.equal(full.match(/scope="row"/g).length,6);
assert.match(full,/Booking lead[^]*?<strong>7h 10m 36s<\/strong><\/td><td>210<\/td>/);
const checkout = comparison(mixed,false);
for (const table of [full,checkout]) {
  assert.match(table,/Rig preparation[^]*?FO arrived → rigs ready \(zero if already ready\)<\/small><\/th><td><strong>4s<\/strong><\/td><td>165<\/td>[^]*?FO waiting for rigs[^]*?Preparation started → rigs ready<\/small><\/th><td><strong>4m 23s<\/strong><\/td><td>65<\/td>/);
}
assert.equal(checkout.match(/scope="row"/g).length,4);
assert.doesNotMatch(checkout,/Booking lead|FO clear out/);
assert.match(checkout,/4s/);
assert.match(render([{...sample,ready_at:''}]),/<strong>—<\/strong><\/td><td>0<\/td>/);
assert.match(render([{...sample,ready_at:stamp(-2)}]),/<strong>0s<\/strong><\/td><td>1<\/td>/);
const AnalyticsMore = require('../src/app/qc-tracker/AnalyticsMore').default;
const row = {...sample,booking_id:'first',fo_id:'officer',fo_name:'Sample',created_by_name:'Ops',rig_ids:'IC-1',note:''};
const hourly = renderToStaticMarkup(createElement(AnalyticsMore,{live:[row,{...row,booking_id:'second',issued_at:''}],keep:{},team:'',now:Date.parse(stamp(100))}));
assert.doesNotMatch(hourly,/Rigs by IC number|Times issued/);
assert.doesNotMatch(hourly,/By person|Avg \/ role/);
assert.match(hourly,/Repeat late FOs[^]*Peak hours · Average FO wait[^]*Late allocations \(after the Ops deadline\)[^]*Who is not following the process[^]*What went wrong[^]*By IM person/);
assert.match(hourly,/Equipment \(selected dates\)[^]*From[^]*To[^]*Planned[^]*Issued/);
assert.match(hourly,/14:00: 7m 00s · 1\/2 timed/);
const bySeconds = seconds => renderToStaticMarkup(createElement(AnalyticsMore,{
  live:seconds.map((s,i)=>({...row,booking_id:String(i),issued_at:new Date(Date.parse(row.reported_at)+s*1000).toISOString()})),
  keep:{},team:'',now:Date.parse(stamp(100))}));
assert.match(bySeconds([25]),/<b>25s<\/b>/);
assert.match(bySeconds([421,450]),/<b>7m 16s<\/b>/);
assert.match(bySeconds([59,60]),/<b>1m 00s<\/b>/);
assert.match(bySeconds([3599,3600]),/<b>1h 00m 00s<\/b>/);
assert.match(bySeconds([25836]),/14:00: 7h 10m 36s · 1\/1 timed/);
const hourlyRows = [10,5,0,null].map((wait,i)=>({...row,booking_id:`hour-${i}`,
  reported_at:stamp(i*60),issued_at:wait===null?'':stamp(i*60+wait)}));
const chart = renderToStaticMarkup(createElement(AnalyticsMore,{
  live:hourlyRows.reverse(),keep:{},team:'',now:Date.parse(stamp(300)),
})).match(/<figure[^>]*aria-label="Average FO wait by arrival hour"[^]*?<\/details>/)[0];
assert.deepEqual([...chart.matchAll(/scope="row">([^<]+)/g)].map(m=>m[1]),['14:00','15:00','16:00','17:00']);
// Read each plotted x coordinate back as an IST hour on a fixed midnight–23:00 axis.
const hourPaths = html => html.replace(/([ML])([\d.]+),/g,(_,op,x)=>`${op}${Number((Number(x)*23/100).toFixed(4))},`);
const checkDay = html => assert.deepEqual([...html.matchAll(/data-hour="(\d+)"[^>]*><span>(\d\d:00)<\/span>/g)]
  .map(m=>[Number(m[1]),m[2]]),Array.from({length:24},(_,i)=>[i,`${String(i).padStart(2,'0')}:00`]));
checkDay(chart);
assert.match(hourPaths(chart),/<path d="M14,0 L15,50 L16,100"/);
assert.match(chart,/<linearGradient/);
assert.match(chart,/Peak wait<\/span><strong>10m 00s<\/strong>[^]*<b>14:00 IST<\/b>/);
assert.match(chart,/data-align="[^"]+" data-below="false">5m 00s<\/span>/);
assert.doesNotMatch(chart,/stroke-dasharray|Dotted lines/);
assert.match(chart,/16:00: 0s · 1\/1 timed/);
assert.match(chart,/17:00: No recorded time · 0\/1 timed/);
assert.doesNotMatch(chart,/NaN|Infinity/);
const HourlyLine = require('../src/app/qc-tracker/TimeColumns').default;
const plot = points=>renderToStaticMarkup(createElement(HourlyLine,{title:'Wait',points}));
const hour = (h,value)=>({label:`${h}:00`,value,detail:value===null?'0/1 timed':'1/1 timed'});
const gaps = plot([hour(10,0),hour(12,5),hour(13,null),hour(14,10)]);
assert.doesNotMatch(gaps,/<linearGradient/);
assert.match(hourPaths(gaps),/<path d="M10,100 M12,50 M14,0"/);
assert.match(hourPaths(gaps),/<path d="M10,100 L12,50 M12,50 L14,0"[^>]*stroke-dasharray="[^"]+" stroke-linecap="round"/);
assert.match(gaps,/Dotted lines connect across hours with no recorded wait/);
assert.match(gaps,/13:00: No recorded time/);
const afternoon = plot([hour(12,10),hour(13,8),hour(15,1),hour(16,2)]);
assert.match(hourPaths(afternoon),/<path d="M12,0 L13,20 M15,90 L16,80"/);
assert.match(hourPaths(afternoon),/<path d="M13,20 L15,90"[^>]*stroke-dasharray/);
assert.match(hourPaths(afternoon),/<path d="M12,100 L12,0 L13,20 L13,100 Z M15,100 L15,90 L16,80 L16,100 Z" fill="url/);
assert.doesNotMatch(afternoon,/aria-label="14:00:/);
assert.match(hourPaths(plot([hour(10,0)])),/<path d="M10,100"/);
assert.match(plot([hour('00',0),hour(23,10)]),/<path d="M0,100 M100,0"/);
for (const points of [[],[hour(10,null)],[hour(10,0)]]) checkDay(plot(points));
assert.doesNotMatch(plot([hour(10,null)]),/<svg|NaN|Infinity/);
console.log('Stage comparison and hourly wait charts passed');

const measured = [10,100].map((seconds,i)=>({...row,booking_id:`timed${i}`,hand_at:stamp(1),
  issued_at:new Date(Date.parse(stamp(1))+seconds*1000).toISOString(),issued_by:'Issuer',
  exit_at:new Date(Date.parse(stamp(1))+(seconds+22)*1000).toISOString(),exit_by:'Desk'}));
const history=[...measured,{...row,issued_by:'Issuer',exit_at:''}];
assert.equal(cycleTimes(history).issue.count,2);
const stats=renderToStaticMarkup(createElement(AnalyticsMore,{live:history,keep:{},team:'',now:Date.parse(stamp(100))}));
assert.match(stats,/55s<\/td><td>10s<\/td><td>1m 40s<\/td><td>2/);
assert.match(stats,/Issuer<\/b><\/td><td>55s \(2\)/);
assert.match(stats,/Desk<\/b><\/td><td>—<\/td><td>22s \(2\)/);
console.log('IM timing, attribution, legacy exclusion and seconds passed');

const brief = {...row, prep_at:new Date(Date.parse(row.ready_at)-25000).toISOString(), issued_at:new Date(Date.parse(row.reported_at)+25000).toISOString()};
assert.match(render([brief]), /Preparation started → rigs ready<\/small><\/th><td><strong>25s<\/strong><\/td><td>1<\/td>/);
const {trackerStats}=require('../src/lib/qc-tracker');
const {minuteSeconds}=require('../src/app/qc-tracker/TimeColumns');
assert.equal(minuteSeconds(trackerStats([brief],Date.now(),'seconds').avgWait),'25s');
assert.equal(trackerStats([brief]).avgWait,0);
const Flagged=require('../src/app/qc-tracker/FlaggedOfficers').default;
assert.match(renderToStaticMarkup(createElement(Flagged,{rows:[{name:'Test',times:3,avg:16.5,ops:'Desk'}]})),/16m 30s/);
console.log('Stage tooltips, group averages and flagged FO seconds passed');
assert.deepEqual([0,5,59,60,65].map(seconds=>minuteSeconds(seconds/60)),['0s','5s','59s','1m 00s','1m 05s']);
assert.deepEqual([3599,3600,3665,90061].map(seconds=>minuteSeconds(seconds/60)),['59m 59s','1h 00m 00s','1h 01m 05s','25h 01m 01s']);
const {buildTrackerXlsx, bookingNoteText, roadOf}=require('../src/lib/qc-tracker');
const {readXlsx}=require('../src/lib/xlsx-read');
const note='Business: A · road 25 min (10 km) + 75 min = 1 h 40 m · Extra';
assert.equal(bookingNoteText(note),'Business: A · road 25m 00s (10 km) + 1h 15m 00s = 1h 40m 00s · Extra');
assert.equal(roadOf({note}).totalMin,100);
const [summary, bookings, late]=readXlsx(buildTrackerXlsx([{...brief,note,report_at:stamp(-70)}],[],'Test'));
assert.deepEqual(summary.values.find(r=>r[0].startsWith('Avg FO wait')).slice(1),['0','25s']);
assert.deepEqual(bookings.values[1].slice(-5,-3),['25m 00s','1h 40m 00s']);
assert.equal(bookings.values[1].at(-2),'25s');
assert.equal(late.values[1].at(-1),'1h 10m 00s');
const {displayHms}=require('../src/lib/duration');
assert.deepEqual(['','unknown','0:00:15','0:05:04','600:01:07'].map(displayHms),['—','unknown','15s','5m 04s','600h 01m 07s']);
console.log('Road notes, Excel durations and SD time labels passed');
