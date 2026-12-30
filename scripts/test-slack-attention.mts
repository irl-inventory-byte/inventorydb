import assert from 'node:assert/strict';
import {cityMessages, SLACK_HOURS} from '../src/lib/slack-attention';
type Row = Parameters<typeof cityMessages>[0][number];
const row = (id:string, city='City A', role='FO') => ({id, city, role, person:'Sample', type:'Rig', hours:49} as Row);
const build = (rows:Row[]) => cityMessages(rows,new Map(), '3 PM IST',new Map([['1','TAG-1']]));
assert.deepEqual(SLACK_HOURS,[2,8,11,15,18]);
assert.deepEqual(build([row('4','City A','IM')]),[]);
const reports=build([row('1'),row('2'),row('3'),row('4','B','IFO')]);
assert.equal(reports.length,2);
assert.deepEqual(reports[0].blocks.map(b=>b.type),['header','section','table']);
assert.deepEqual(reports[0].blocks[1].text,{type:'mrkdwn',text:'3 PM IST\n\nHi Team,'});
const table=reports[0].blocks[2].rows as {text:string}[][];
assert.equal(table.length,4);
assert.deepEqual(table[1].map(c=>c.text),['1','Sample','FO','-','Rig','TAG-1','2 days']);
for (const [hours, expected] of [
  [48 - 1/3600, '47 hours'], [48, '2 days'], [109 + 16/60 + 52/3600, '4 days'],
] as const) {
  const message = build([{...row('1','City A','IFO'), hours}])[0];
  const cells = message.blocks[2].rows as {text:string}[][];
  assert.equal(cells[1][6].text, expected);
}
assert.equal(table[2][5].text,'2');
assert.match(JSON.stringify(reports[1].blocks[2]),/"IFO"/);
const split=build(Array.from({length:51},(_,i)=>row(String(i))));
assert.equal(split.length,2);
assert.match(JSON.stringify(split[1].blocks[2]),/"51"/);
assert.doesNotMatch(JSON.stringify([reports,split]),/```|Automated notification|overdue for return|delayed items|FOs\/IFOs|Need Attention Report|attention\?city=/i);
console.log('City Slack reports passed');
