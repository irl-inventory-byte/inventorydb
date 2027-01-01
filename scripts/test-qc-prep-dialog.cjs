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
let afterReturn;
require.cache[require.resolve(path+'actions')]={exports:{changeRigCount:async()=>{},pullBack:async()=>{},replaceReservedRig:async()=>{},assignReturnedRig:async()=>{},saveTicket:async(action,data)=>{
  if(action==='changeRigCount'){calls.push([action,data.get('from'),data.get('rigs'),data.get('reason')]);return {failed:false,message:'2 reserved'};}
  if(action==='pullBack' && data.get('reduceCount')==='yes'){calls.push([action,'reduce',data.getAll('returnRig')]);return {failed:false,message:'Reduced count'};}
  if(action==='assignReturnedRig'){calls.push([action,data.get('id'),data.get('returned'),data.getAll('rig')]);return data.get('rig')==='133'?{failed:true,message:'Choose another rig'}:{failed:false,message:'Replacement reserved'};}
  if(action==='replaceReservedRig'){calls.push([action,data.get('id'),data.get('previousRig'),data.getAll('rig')]);return {failed:false,message:'IC updated'};}
  if(action==='startPrep'){calls.push([action,data.get('id')]);return {failed:false,message:'Preparing'};}
  if(action==='pullBack'){calls.push([action,data.getAll('returnRig')]);afterReturn?.();return {failed:false,message:'Returned',reassignId:afterReturn?'test':undefined};}
  calls.push([action,data.getAll('rig'),data.get('ready')]);
  return calls.filter(c=>c[0]==='prepareBooking').length===1 ? {failed:true,message:'Not passed'} : {failed:false,message:'Rigs ready'};
}}};
const {act,createElement:h}=require('react');
const root=require('react-dom/client').createRoot(document.querySelector('main'));
const {default:Queue,PrepDialog,QcPrepButtons}=require(path+'TicketQueue');
const Ic=require(path+'IcNumber').default;
const get=s=>document.querySelector(s);
const click=async s=>act(async()=>get(s).click());
(async()=>{
 const showTicket=started=>act(async()=>root.render(h(Queue,null,h('details',{open:true,className:'ticketDetails'},
   h(PrepDialog,{id:'test',quick:true,prepared:started,name:'Officer'},
     h('form',{key:String(started),'data-ticket-action':started?'prepareBooking':'startPrep'},
       h('input',{type:'hidden',name:'id',value:'test'}),
       started && h('input',{type:'hidden',name:'ready',value:'1'}),
       started && h(Ic,{id:'',number:1,required:true}),h(QcPrepButtons,{started})))))));
 const open=()=>click('[aria-haspopup=dialog]');
 await showTicket(false);
 await open();assert.equal(get('[type=submit]').textContent,'Start preparing');assert(!get('[name=rig]'));
 await click('dialog button[type=button]');assert(!get('dialog').open);assert.equal(calls.length,0);
 await open();await click('[type=submit]');assert.deepEqual(calls,[['startPrep','test']]);
 await showTicket(true);
 assert(get('dialog').open);assert.equal(get('[type=submit]').textContent,'Mark ready');get('[name=rig]').value='123';
 await click('dialog button[type=button]');assert(!get('dialog').open);
 await open();assert.equal(get('[name=rig]').value,'');
 await act(async()=>get('dialog').dispatchEvent(new window.Event('cancel',{cancelable:true})));
 assert(!get('dialog').open);await open();await click('[type=submit]');assert.equal(calls.length,1);
 get('[name=rig]').value='123';await click('[type=submit]');
 assert(get('dialog').open);assert.match(get('dialog').textContent,/Not passed/);assert.equal(get('[name=rig]').value,'123');
 get('[name=rig]').value='124';await click('[type=submit]');assert(!get('dialog').open);
 assert.match(document.body.textContent,/Rigs ready/);assert.deepEqual(calls,[['startPrep','test'],['prepareBooking',['123'],'1'],['prepareBooking',['124'],'1']]);
 const RigActions=require(path+'RigActions').default;
 const showRigs=(rigs,version)=>act(async()=>root.render(h(Queue,null,h(RigActions,{key:version,rigs,team:'qc',booking:'test',version,reassign:true,allowReturn:true,fo:'Officer',hub:'Hub'}))));
 await showRigs(['IC-1','IC-2'],'before');
 const url=window.location.href;
 await click('[aria-label="Reassign rig IC-2"]');
 const inline=get('form[data-ticket-action=replaceReservedRig]');
 assert(inline && !inline.querySelector('select'));
 assert.equal(inline.querySelectorAll('input:not([type=hidden])').length,1);
 assert.equal(document.activeElement,inline.querySelector('[name=rig]'));
 await click('form[data-ticket-action=replaceReservedRig] [type=button]');
 assert(!get('form[data-ticket-action=replaceReservedRig]'));
 await click('[aria-label="Reassign rig IC-2"]');
 await click('form[data-ticket-action=replaceReservedRig] [type=submit]');
 assert.equal(calls.length,3);
 get('[name=rig]').value='321';
 await click('form[data-ticket-action=replaceReservedRig] [type=submit]');
 assert.deepEqual(calls.pop(),['replaceReservedRig','test','IC-2',['321']]);
 await showRigs(['IC-1','IC-321'],'updated');
 assert(!get('form[data-ticket-action=replaceReservedRig]'));
 assert(get('[aria-label="Reassign rig IC-321"]'));
 assert.equal(window.location.href,url);
 console.log('Inline Reassign opens one IC field and updates without navigation');
 await act(async()=>root.render(h(Queue,null,h(RigActions,{rigs:['IC-1','IC-2'],team:'qc',booking:'test',batch:'batch',version:'v',allowReturn:true,fo:'Officer',hub:'Hub'}))));
 const chosen=()=>[...document.querySelectorAll('[name=returnRig]:checked')].map(input=>input.value);
 await click('[aria-label="Pull back IC-2"]');assert.deepEqual(chosen(),['IC-2']);
 await click('[aria-label="Pull back IC-1"]');assert.deepEqual(chosen(),['IC-1']);
 await click('form button[type=button]');assert(get('form').hidden);assert.equal(calls.length,3);
 await click('[aria-label="Pull back IC-2"]');get('[name=reason]').value='Repair';
 await click('[name=physicalReturn]');await click('form button:not([type])');
 assert.deepEqual(calls.at(-1),['pullBack',['IC-2']]);assert.match(document.body.textContent,/Returned/);
 assert(!get('dialog[open]'));
 window.HTMLElement.prototype.scrollIntoView=()=>{};
 const replacement=started=>h(Queue,null,h('div',{className:'rigActions',id:'reassign-test'},
   h(PrepDialog,{id:'test',quick:true,prepared:started,name:'Officer',reassign:true},
     h('form',{key:String(started),'data-ticket-action':started?'prepareBooking':'startPrep'},
       h('input',{type:'hidden',name:'id',value:'test'}),
       started && h('input',{type:'hidden',name:'ready',value:'1'}),
       started && h(Ic,{id:'',number:1,required:true}),
       started && h(Ic,{id:'',number:2,required:true}),
       h(QcPrepButtons,{started,reassign:true})))));
 afterReturn=()=>root.render(replacement(false));
 await act(async()=>root.render(h(Queue,null,h(RigActions,{key:'remaining',rigs:['IC-1'],team:'qc',booking:'test',batch:'batch',version:'v2',allowReturn:true,fo:'Officer',hub:'Hub'}))));
 await click('[aria-label="Pull back IC-1"]');get('[name=reason]').value='Repair';
 await click('[name=physicalReturn]');await click('form button:not([type])');
 assert(get('dialog').open);assert(!get('.rigPull'));assert.match(get('dialog').textContent,/Reassign IC numbers/);
 await click('[type=submit]');
 await act(async()=>root.render(replacement(true)));
 assert.equal(get('dialog[open] [type=submit]').textContent,'Update');
 const inputs=document.querySelectorAll('[name=rig]');
 inputs[0].value='301';inputs[1].value='302';
 await click('[type=submit]');
 assert.deepEqual(calls.at(-1),['prepareBooking',['301','302'],'1']);
 assert(!get('dialog').open);
 console.log('Final pullback opens reassignment and Update submits all replacement ICs');
 const slots=[{id:'IC-133',returned:'e-pull'},{id:'IC-2'},{id:'IC-3'}];
 await act(async()=>root.render(h(Queue,null,h(RigActions,{key:'partial',rigs:['IC-2','IC-3'],slots,team:'qc',booking:'test',batch:'batch',version:'partial',swapVersion:'one',allowReturn:true,fo:'Officer',hub:'Hub'}))));
 assert(!get('[aria-label="Pull back IC-133"]'));
 assert(get('[aria-label="Pull back IC-2"]') && get('[aria-label="Pull back IC-3"]'));
 await click('[aria-label="Reassign IC-133"]');
 assert.equal(document.querySelectorAll('dialog[open] [name=rig]').length,1);
 await click('dialog[open] [type=button]');
 assert(!get('dialog[open]'));
 await click('[aria-label="Reassign IC-133"]');
 get('dialog[open] [name=rig]').value='133';
 await click('dialog[open] [type=submit]');
 assert.match(get('dialog[open]').textContent,/Choose another rig/);
 get('dialog[open] [name=rig]').value='321';
 await click('dialog[open] [type=submit]');
 assert.deepEqual(calls.at(-1),['assignReturnedRig','test','e-pull',['321']]);
 assert(!get('dialog[open]'));assert.equal(window.location.href,url);
 console.log('Reassign popup: one field, Cancel, correction and Update on the same page passed');
 assert(!get('[name=reduceCount]'));
 const booked={rigs:['IC-1','IC-2','IC-3','IC-4'],bookedCount:4,team:'qc',booking:'test',batch:'',version:'v1',allowReturn:true,fo:'Officer',hub:'Hub'};
 await act(async()=>root.render(h(Queue,null,h(RigActions,{...booked,key:'initial'}))));
 await click('[aria-label="Pull back IC-3"]');
 assert.equal(get('[name=reduceCount]').checked,false);
 await click('[name=returnRig][value="IC-4"]');await click('[name=reduceCount]');
 get('[name=reason]').value='Fewer needed';
 await click('form[data-ticket-action=pullBack] button:not([type])');
 assert.deepEqual(calls.at(-1),['pullBack','reduce',['IC-3','IC-4']]);
 assert.match(get('[role=status]').textContent,/Reduced count/);
 await act(async()=>root.render(h(Queue,null,h(RigActions,{...booked,key:'pulled',rigs:booked.rigs.slice(0,2),slots:booked.rigs.map((id,i)=>({id,returned:i>1?`r${i}`:''}))}))));
 await click('summary');
 const resize=get('[data-ticket-action=changeRigCount]');
 assert.equal(resize.querySelector('[name=rigs]').value,'2');
 resize.querySelector('[name=reason]').value='Plan changed';
 await click('[data-ticket-action=changeRigCount] button');
 assert.deepEqual(calls.at(-1),['changeRigCount','qc','2','Plan changed']);
 assert.match(get('[role=status]').textContent,/2 reserved/);
 await act(async()=>root.render(h(require(path+'RigCountEdit').default,{booking:'test',version:'ops',team:'ops',reserved:booked.rigs,count:4,min:1,max:20})));
 await click('summary');
 assert(!get('[name=returnRig]'));
 await act(async()=>{
   const input=get('[name=rigs]');
   Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(input,'2');
   input.dispatchEvent(new window.Event('input',{bubbles:true}));
 });
 assert.match(get('legend').textContent,/Choose 2 reserved rigs/);
 await click('[name=returnRig][value="IC-3"]');await click('[name=returnRig][value="IC-4"]');
 assert.deepEqual(new window.FormData(get('form')).getAll('returnRig'),['IC-3','IC-4']);
 console.log('Ops release selection and QC count reductions during or after pullback passed');
 act(()=>root.unmount());window.close();console.log('QC dialog cancel, escape, required field, correction and mark ready passed');
})().catch(e=>{console.error(e);process.exitCode=1});
