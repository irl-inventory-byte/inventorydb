// Mount the queue without a backend. Cancel and Escape must never start preparation.
const assert=require('node:assert/strict');
const {window}=new (require('jsdom').JSDOM)('<main></main>');
const {document}=window;
Object.assign(globalThis,{window,document,FormData:window.FormData,HTMLFormElement:window.HTMLFormElement,IS_REACT_ACT_ENVIRONMENT:true});
window.HTMLDialogElement.prototype.showModal=function(){this.open=true};
window.HTMLDialogElement.prototype.close=function(){this.open=false};
window.scrollBy=()=>{};
require.extensions['.css']=m=>m.exports=new Proxy({},{get:(_,key)=>key==='__esModule'?false:key});
const path='../src/app/qc-tracker/';
const calls=[];
require.cache[require.resolve(path+'actions')]={exports:{saveTicket:async(action,data)=>{
  calls.push([action,data.getAll('rig'),data.get('ready')]);
  return calls.length===1 ? {failed:true,message:'Not passed'} : {failed:false,message:'Rigs ready'};
}}};
const {act,createElement:h}=require('react');
const root=require('react-dom/client').createRoot(document.querySelector('main'));
const {default:Queue,PrepDialog,QcPrepButtons}=require(path+'TicketQueue');
const Ic=require(path+'IcNumber').default;
const get=s=>document.querySelector(s);
const click=async s=>act(async()=>get(s).click());
(async()=>{
 await act(async()=>root.render(h(Queue,null,h('details',{open:true,className:'ticketDetails'},
   h(PrepDialog,{id:'test',quick:true,prepared:false,name:'Officer'},
     h('form',{'data-ticket-action':'prepareBooking'},h('input',{type:'hidden',name:'ready',value:'1'}),
       h(Ic,{id:'',number:1,required:true}),h(QcPrepButtons)))))));
 const open=()=>click('[aria-haspopup=dialog]');
 await open();assert(get('dialog').open);get('[name=rig]').value='123';
 await click('dialog button[type=button]');assert(!get('dialog').open);
 await open();assert.equal(get('[name=rig]').value,'');
 await act(async()=>get('dialog').dispatchEvent(new window.Event('cancel',{cancelable:true})));
 assert(!get('dialog').open);await open();await click('[type=submit]');assert.equal(calls.length,0);
 get('[name=rig]').value='123';await click('[type=submit]');
 assert(get('dialog').open);assert.match(get('dialog').textContent,/Not passed/);assert.equal(get('[name=rig]').value,'123');
 get('[name=rig]').value='124';await click('[type=submit]');assert(!get('dialog').open);
 assert.match(document.body.textContent,/Rigs ready/);assert.deepEqual(calls,[['prepareBooking',['123'],'1'],['prepareBooking',['124'],'1']]);
 act(()=>root.unmount());window.close();console.log('QC dialog cancel, escape, required field, correction and immediate readiness passed');
})().catch(e=>{console.error(e);process.exitCode=1});
