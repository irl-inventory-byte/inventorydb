// node --import tsx scripts/test-cycle-times.cjs
const assert = require('node:assert/strict');
const {createElement} = require('react');
const {renderToStaticMarkup} = require('react-dom/server');
require.extensions['.css'] = m => m.exports = {};
const {cycleTimes} = require('../src/app/qc-tracker/cycle-times');
const CycleTimes = require('../src/app/qc-tracker/CycleTimes').default;
const stamp = m => new Date(Date.UTC(2026,11,28,9,m)).toISOString();
const sample = {rigs:'1',created_at:stamp(-454), report_at:stamp(0),reported_at:stamp(0),prep_at:stamp(-8),ready_at:stamp(0),hand_at:stamp(7),issued_at:stamp(7),exit_at:stamp(95)};
const render = rows => renderToStaticMarkup(createElement(CycleTimes,{data:cycleTimes(rows)}));
const markup = render([{...sample,issued_at:stamp(8),exit_at:stamp(96)}]);
assert.doesNotMatch(markup,/Time calculation|Median|90th percentile|>Average<\/button>/);
for (const text of ['454m 00s','8m 00s','1m 00s','7m 00s','88m 00s','Stage comparison · Average','Checkout only','All stages']) assert(markup.includes(text),text);
assert.match(render([{...sample,cancel_at:stamp(1)}]),/No non-cancelled/);
const data=cycleTimes([{...sample,ready_at:stamp(-1)},{...sample,ready_at:stamp(2)},{...sample,ready_at:stamp(40)},{...sample,rigs:'0'},{...sample,ready_at:''},{...sample,cancel_at:stamp(2)}]);
assert.deepEqual(data.wait,{count:3,average:14,median:2,p90:40});
assert.equal(data.readyOnArrival,1);
assert.equal(data.checkout.count,5);
assert.equal(cycleTimes([{...sample,exit_at:''}]).clear.average,null);
console.log('Cycle times and rendered summaries passed');
assert.match(markup,/Stage comparison · Average/);
assert.match(markup,/height:87.5%/); // 7 min pickup vs 8 min preparation
assert.match(markup,/height:100%/);
assert.match(render([{...sample,ready_at:''}]),/No time · 0 tickets/);
const AnalyticsMore = require('../src/app/qc-tracker/AnalyticsMore').default;
const row = {...sample,booking_id:'first',fo_id:'officer',fo_name:'Sample',created_by_name:'Ops',rig_ids:'IC-1',note:''};
const hourly = renderToStaticMarkup(createElement(AnalyticsMore,{live:[row,{...row,booking_id:'second',issued_at:''}],keep:{},team:'',now:Date.parse(stamp(100))}));
assert.doesNotMatch(hourly,/Rigs by IC number|Times issued/);
assert.match(hourly,/Equipment \(selected dates\)[^]*From[^]*To[^]*Planned[^]*Issued/);
assert.match(hourly,/14:00: 7m 00s · 1\/2 timed/);
const bySeconds = seconds => renderToStaticMarkup(createElement(AnalyticsMore,{
  live:seconds.map((s,i)=>({...row,booking_id:String(i),issued_at:new Date(Date.parse(row.reported_at)+s*1000).toISOString()})),
  keep:{},team:'',now:Date.parse(stamp(100))}));
assert.match(bySeconds([25]),/<b>25s<\/b>/);
assert.match(bySeconds([421,450]),/<b>7m 16s<\/b>/);
assert.match(bySeconds([59,60]),/<b>1m 00s<\/b>/);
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
assert.match(render([brief]), /Rig prep: 25s · 1 ticket/);
const {trackerStats}=require('../src/lib/qc-tracker');
const {minuteSeconds}=require('../src/app/qc-tracker/TimeColumns');
assert.equal(minuteSeconds(trackerStats([brief],Date.now(),'seconds').avgWait),'25s');
assert.equal(trackerStats([brief]).avgWait,0);
const Flagged=require('../src/app/qc-tracker/FlaggedOfficers').default;
assert.match(renderToStaticMarkup(createElement(Flagged,{rows:[{name:'Test',times:3,avg:16.5,ops:'Desk'}]})),/16m 30s/);
console.log('Stage tooltips, group averages and flagged FO seconds passed');
assert.deepEqual([0,5,59,60,65].map(seconds=>minuteSeconds(seconds/60)),['0s','5s','59s','1m 00s','1m 05s']);
