// Exercise the mounted form without contacting the database or sending inventory.
const assert = require('node:assert/strict');
const {JSDOM}=require('jsdom');
const {window}=new JSDOM('<main></main>');
const {document}=window;
Object.assign(globalThis,{window,document,FormData:window.FormData,IS_REACT_ACT_ENVIRONMENT:true});
window.HTMLDialogElement.prototype.showModal=function(){this.open=true};
window.HTMLDialogElement.prototype.close=function(){this.open=false};
require.extensions['.css']=m=>m.exports={};
const {act,createElement:h}=require('react');
const {createRoot}=require('react-dom/client');
const requests=[];
const ticket={id:'visit',version:'revision',fo:'Sample FO',rigs:['IC-369','IC-481'],scheduled:'26 Dec 2026, 7:26 am'};
require.cache[require.resolve('../src/app/handover/actions')]={exports:{
 sendCards:async()=>assert.fail('unexpected fallback'),
 sendFromDesk:async data=>{requests.push(Object.fromEntries(data));if(!data.has('arrivalVersion'))return ticket;}
}};
const Form=require('../src/app/handover/send/SendForm').default;
(async()=>{
 const root=createRoot(document.querySelector('main'));
 const fields={scanned:'ic-369\nic-481',note:'Keep notes',recipientRole:'fo',recipient:'person',fromHub:'hub',hub:'hub',confirmReceipt:'IC-481'};
 await act(async()=>root.render(h(Form,{desk:true},...Object.entries(fields).map(([name,value])=>h('textarea',{key:name,name,defaultValue:value})),h('button',null,'Send'))));
 const click=async el=>act(async()=>el.click());
 const dialog=document.querySelector('dialog');
 await click(document.querySelector('form button'));
 assert(dialog.open);assert.match(dialog.textContent,/Sample FO/);assert.match(dialog.textContent,/IC-369, IC-481/);
 await click(dialog.querySelector('button:last-child'));
 assert(!dialog.open);assert.equal(requests.length,1);
 assert.deepEqual(Object.fromEntries(new FormData(document.querySelector('form'))),fields);
 await click(document.querySelector('form button'));
 await click(dialog.querySelector('button:first-child'));
 assert.deepEqual(requests[2],{...fields,qcBooking:'visit',arrivalVersion:'revision'});
 act(()=>root.unmount());window.close();console.log('Arrival prompt, back to scan and confirmed submission passed');
})().catch(e=>{console.error(e);process.exitCode=1});
