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
const SendToFields=require('../src/app/handover/send/SendToFields').default;
(async()=>{
 const root=createRoot(document.querySelector('main'));
 const fixed={scanned:'ic-369\nic-481',note:'Keep notes',fromHub:'hub',confirmReceipt:'IC-481'};
 const fields={...fixed,recipientRole:'fo',recipient:'person',hub:'hub',maskAndHeadcap:'yes'};
 await act(async()=>root.render(h(Form,{desk:true},...Object.entries(fixed).map(([name,value])=>h('textarea',{key:name,name,defaultValue:value})),
   h(SendToFields,{groups:[{role:'fo',label:'FO',people:[{id:'person',label:'Sample FO'},{id:'second',label:'Another FO'}]}],hubs:[{id:'hub',name:'Main'}]}),
   h('button',null,'Send'))));
 const click=async el=>act(async()=>el.click());
 const dialog=document.querySelector('dialog');
 const choose=async(selector,value)=>act(async()=>{
   const select=document.querySelector(selector);
   select.value=value;
   select.dispatchEvent(new window.Event('change',{bubbles:true}));
 });
 assert(!document.querySelector('[name=maskAndHeadcap]'));
 await choose('[aria-label=Category]','fo');
 await choose('#recipient','second');
 await choose('#hub','hub');
 await click(document.querySelector('form button'));
 assert(!dialog.open);assert.equal(requests.length,0);
 const answer=value=>click(document.querySelector(`[name=maskAndHeadcap][value=${value}]`));
 await answer('yes');await answer('no');
 assert.deepEqual(new FormData(document.querySelector('form')).getAll('maskAndHeadcap'),['no']);
 await choose('#recipient','person');
 assert(!document.querySelector('form').checkValidity());
 await answer('yes');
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
