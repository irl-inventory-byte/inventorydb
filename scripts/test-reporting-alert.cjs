// node --import tsx scripts/test-reporting-alert.cjs
const assert = require('node:assert/strict');
const React = require('react');
const {renderToStaticMarkup: render} = require('react-dom/server');
const base = '../src/app/qc-tracker/';
require.extensions['.css'] = m => m.exports = {};
const {reportingList} = require(base+'reporting-list');
const now = Date.parse('2026-12-26T23:45:00+05:30');
const visit = (id, minutes, opts={}) => ({booking_id:id,fo_name:id,rigs:'2',hub:'blr',note:'',report_at:new Date(now+minutes*60000).toISOString(),...opts});
const rows = [visit('boundary',30),visit('overdue',-1),visit('due now',0),visit('later',31),visit('soon',20,{fo_phone:'555002'}),
  visit('ready',3,{ready_at:'yes',fo_id:'p1'}),visit('Delhi visit',12,{hub:'del'}),visit('items',2,{rigs:'0'}),
  ...['cancel_at','issued_at','leave_at','reported_at','exit_at','issue_batch'].map(key=>visit(key,5,{[key]:'yes'}))];
const hubs=[{hub_id:'blr',name:'Bangalore'},{hub_id:'del',name:'Delhi'}];
const people=[{person_id:'p1',role:'fo',mobile:'555001',linked_user:'ready@example.test'}];
let selectedTeam='qc';
const stub=(path,exports)=>require.cache[require.resolve(path)]={exports};
stub('../src/lib/authz',{requireRole:async(...roles)=>assert(roles.includes(selectedTeam))});
stub('../src/lib/store',{getStore:()=>({list:async key=>({qc_tracker:rows,hubs,qc_checks:[],people})[key]})});
const {reportingUpdate}=require(base+'reporting-update');
const {default:Alert,dueVisits}=require(base+'ReportingAlert');
const qc=reportingList('qc',rows,hubs,now,people);
const im=reportingList('im',rows,hubs,now,people);
const names=(s,t=now)=>dueVisits(s,t).map(v=>v.name);
assert.deepEqual(names(qc),['ready','soon']);
assert.deepEqual(names(im),['items','ready','Delhi visit','soon']);
assert.deepEqual(names(qc,now+1000),['ready','soon','boundary']);
assert.deepEqual(names(qc,now+3*60000),['soon','boundary','later']);
// Drive the component's dismiss/reopen handlers without a browser or real timers.
let keys=[], states;
React.useEffect=()=>{};
React.useState=()=>[states.shift(), next=>{keys=next}];
function screen(time){
  states=[keys,undefined,time];
  return Alert({initial:qc,team:'qc',account:'test'});
}
const popup=screen(now);
assert.match(render(popup),/Reporting in under 30 min \(2\)/);
assert.match(render(popup),/>20m 00s</);
assert.match(render(screen(now+19*60000+45*1000)),/>15s</);
assert.match(render(popup),/12:05 am IST/i);
assert.match(render(popup),/Email: ready@example.test<\/span><span>Mobile: 555001/);
assert.match(render(popup),/Email: Not provided<\/span><span>Mobile: 555002/);
popup.props.children[1].props.children[2].props.onClick();
assert.doesNotMatch(render(screen(now)),/<aside/);
assert.match(render(screen(now+1000)),/<aside[^]*boundary/);
screen(now).props.children[0].props.onClick();
assert.match(render(screen(now)),/<aside/);
assert.equal(screen(now+32*60000),null);
(async()=>{
  Date.now=()=>now;
  for(const team of ['qc','im']){
    selectedTeam=team;
    assert.deepEqual(await reportingUpdate(team),team==='qc'?qc:im);
  }
  await assert.rejects(reportingUpdate('ops'),/Invalid team/);
  console.log('Reporting reminders: team queues, status, cutoff, midnight, dismissal, reopening and background updates passed');
})().catch(e=>{console.error(e);process.exitCode=1});
