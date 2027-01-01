// node --import tsx scripts/test-fo-reminders.cjs
// Use only temporary tables and an injected inbox, never a live SMTP transport.
const assert = require('node:assert/strict');
const {Client} = require('pg');
const db = new Client({connectionString:process.env.DATABASE_URL});
const {mock} = require('node:test');
let connections=0;
require.cache[require.resolve('../src/lib/store')]={exports:{getSwitching:()=>{
  connections++;
  return {state:'postgres',pool:db,whenReady:async()=>{}};
}}};
const {checkFoReminders,foReminderTick} = require('../src/lib/fo-reminders');
const {opsDirectory,reminderEmail} = require('../src/lib/fo-reminder-email');
const {OPS_INCHARGES} = require('../src/lib/ops-incharges');
const {foReport} = require('../src/app/qc-tracker/fo-report');
const origin = 'https://inventory.example.test';
const inbox = [];
const send = async message => { inbox.push(message); };
const stamp = hm => `2027-01-01T${hm}+05:30`;
const run = (time, mail=send, database=db) =>
  checkFoReminders(database,mail,origin,()=>new Date(stamp(time)));

(async()=>{
  await db.connect();
  try {
    for (const table of ['settings','qc_tracker','people','hubs','users']) {
      await db.query(`create temporary table ${table} (like public.${table} including defaults including indexes including identity)`);
    }
    await db.query(`insert into hubs(hub_id,name) values ('p','Pune');
      insert into people(person_id,name,linked_user) values
        ('op','Alex Example',''), ('booker','Jo Example',''),
        ('other','Pat Example','pat@example.test'),('off','Disabled',''),('wrong','Viewer','');
      insert into users(email,role,person_id,active,secondary_role) values
        ('alex@example.test','ic','op','true',''),('jo@example.test','admin','booker','true',''),
        ('pat@example.test','qc','','true','ic'),('off@example.test','ic','off','false',''),
        ('viewer@example.test','viewer','wrong','true','')`);
    const add = (id,ic='Alex Example',hm='12:00:00') =>
      db.query(`insert into qc_tracker(booking_id,report_at,fo_name,created_by,created_by_name,hub,fo_id)
        values($1,$2,'Sample FO','jo@example.test',$3,'p','same-fo')`,[id,stamp(hm),ic]);
    await add('morning','Alex Example','07:00:00');
    await add('first');
    await add('later','Pat Example','12:05:00');
    for (const column of ['cancel_at','reported_at','leave_at','late_comment','issued_at','issue_batch','exit_at']) {
      await add(column);
      await db.query(`update qc_tracker set ${column}='saved' where booking_id=$1`,[column]);
    }
    await run('12:29:59');
    assert.equal(inbox.length,0);
    await Promise.all([run('12:30:00'),run('12:30:00')]);
    assert.equal(inbox.length,1);
    const first = inbox[0];
    assert.equal(first.to,'alex@example.test');
    assert(!JSON.stringify(first).includes('jo@example.test'));
    assert.match(first.subject,/Sample FO.*12:00 PM/);
    assert.match(first.text,/Hi Alex,[\s\S]*Pune at 12:00 PM IST on 1 January 2027.*12:30 PM/);
    assert.match(first.html,/Add reason.*Save reason/);
    const link = new URL(first.text.match(/https:\/\/\S+/)[0]);
    assert.equal(link.origin,origin);
    assert.equal(link.pathname,'/qc-tracker');
    assert.equal(link.hash,'#fo-visits');
    assert.equal(link.searchParams.get('view'),'fo');
    const filters = Object.fromEntries(link.searchParams);
    const visit = (await db.query("select * from qc_tracker where booking_id='first'")).rows[0];
    assert.equal(foReport([visit],filters,Date.parse(stamp('12:30:00'))).shown.length,1);
    await run('12:34:59');
    assert.equal(inbox.length,1);
    await run('12:35:00');
    assert.deepEqual(inbox.map(m=>m.to),['alex@example.test','pat@example.test']);
    await run('12:36:00');
    assert.equal(inbox.length,2);
    console.log('30-minute threshold, separate visits, exclusions, assigned recipients, link and duplicate claims passed');

    await add('reason-race');
    const racing = {query:async(sql,params)=>{
      if (sql.includes('insert into settings as s')) {
        await db.query("update qc_tracker set late_comment='Reason provided' where booking_id='reason-race'");
      }
      return db.query(sql,params);
    }};
    await run('12:37:00',send,racing);
    assert.equal(inbox.length,2);
    await add('retry');
    let attempts=0;
    const busy = async () => { attempts++; throw {responseCode:451}; };
    await run('12:38:00',busy);
    await run('12:38:59',busy);
    assert.equal(attempts,1);
    await run('12:39:00');
    await run('12:40:00');
    assert.equal(inbox.length,3);
    await add('unknown-outcome');
    await run('12:41:00',async()=>{ throw {command:'DATA',code:'ETIMEDOUT'}; });
    await run('12:43:00');
    assert.equal(inbox.length,3);
    for (const name of ['Disabled','Viewer','Unknown']) await add(name,name);
    await add('shared','Alex Example, Pat Example');
    await run('12:44:00');
    assert.equal(inbox.length,4);
    assert.deepEqual(inbox[3].bcc,['alex@example.test','pat@example.test']);
    assert(!inbox[3].to);
    const resolve = opsDirectory([
      {name:'Same Name',email:'one@example.test'}, {name:'same  name',email:'two@example.test'},
      {name:'Injected',email:'user@example.test,other@example.test'}, {name:null,email:OPS_INCHARGES[0].email},
    ]);
    assert.deepEqual(resolve('Same Name'),[]);
    assert.deepEqual(resolve('Injected'),[]);
    assert.deepEqual(resolve(OPS_INCHARGES[0].name),[OPS_INCHARGES[0].email.toLowerCase()]);
    const escaped = reminderEmail({...visit,fo_name:'<b>Test</b>\r\nBcc: Bad',location:'<img src=x>'},
      ['test@example.test'],new Date(stamp('12:30:00')),origin);
    assert.doesNotMatch(escaped.html,/<img|<b>Test/);
    assert.doesNotMatch(escaped.subject,/[\r\n]/);
    assert.throws(()=>reminderEmail(visit,['test@example.test'],new Date(),'http://example.test'));
    console.log('Last-second reason, SMTP failures, safe routing, shared visits and escaping passed');

    // Exercise the published tick against the same session, never a real mailbox.
    const mailer=require('nodemailer');
    const captured=[];
    mock.method(mailer,'createTransport',()=>({sendMail:async message=>{
      captured.push({to:message.to,subject:message.subject});return {rejected:[]};
    }}));
    mock.timers.enable({apis:['Date'],now:Date.parse(stamp('14:30:00'))});
    await db.query(`insert into settings(key,value,updated_at,updated_by) values
      ('fo-no-report:old','sent','2026-12-15','fo-reminders'),
      ('other','untouched','2026-12-15','other')`);
    await add('afternoon','Alex Example','14:00:00');
    // This test runs as its own Node process.
    Object.assign(process.env,{AUTH_URL:origin,SMTP_USER:'test@example.test',SMTP_PASS:'dummy',
      SMTP_PORT:'465',NODE_ENV:'production',REPLIT_DEPLOYMENT:'0'});
    await foReminderTick();
    assert.equal(connections,0);
    process.env.REPLIT_DEPLOYMENT='1';
    process.env.NODE_ENV='development';
    await foReminderTick();
    assert.equal(connections,0);
    process.env.NODE_ENV='production';
    await foReminderTick();
    await foReminderTick();
    assert.equal(captured.length,1);
    assert.equal(captured[0].to,'alex@example.test');
    assert.match(captured[0].subject,/2:00 PM/);
    assert.deepEqual((await db.query("select key from settings where key in ('other','fo-no-report:old')")).rows,[{key:'other'}]);
    console.log('Production gate, afternoon visits, mocked SMTP and claim cleanup passed');
  } finally {await db.end();}
})().catch(e=>{console.error(e);process.exitCode=1});
