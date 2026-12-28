'use client';
import { useEffect, useRef, useState } from 'react';
import { TRIP_ITEMS, type DeliveryStop } from '@/lib/ifo-trip';
import { SHARED_CITY } from '@/lib/ifo-cities';
import t from './trip.module.css';

export default function DeliveryStops({cities,initial=[]}:{cities:string[]; initial?:DeliveryStop[]}) {
  const [rows,setRows]=useState(()=>initial.map((stop,id)=>({id,stop})));
  const next=useRef(initial.length);
  const container=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const form=container.current?.closest('form');
    if (!form) return;
    const validate=()=>{
      const city=(name:string)=>(form.elements.namedItem(name) as HTMLSelectElement | null)?.value ?? '';
      const used=new Set([city('from'),city('to')]);
      for(const {id} of rows){
        const select=form.elements.namedItem(`city_${id}`) as HTMLSelectElement;
        select.setCustomValidity(used.has(SHARED_CITY) ? 'Choose individual hubs for a multi-stop trip.' :
          select.value && used.has(select.value) ? 'Choose a different hub for each stop.' : '');
        used.add(select.value);
        const inputs=TRIP_ITEMS.map(([k])=>form.elements.namedItem(`stop_${id}_${k}`) as HTMLInputElement);
        inputs[0].setCustomValidity(inputs.some(input=>input.valueAsNumber>0) ? '' : 'Enter at least one item for this stop.');
      }
    };
    validate();
    form.addEventListener('input',validate);
    return ()=>form.removeEventListener('input',validate);
  },[rows]);
  return <div className={t.stops} ref={container}>
    {rows.map(({id,stop},index)=><fieldset key={id} className={t.stop}>
      <legend>Stop {index+2}</legend>
      <input type="hidden" name="stop" value={id}/>
      <div className={t.stopHead}>
        <label className={t.label}>Delivery hub
          <select required className={t.input} name={`city_${id}`} defaultValue={stop.city}>
            <option value="">Choose a hub</option>
            {cities.map(city=><option key={city}>{city}</option>)}
          </select>
        </label>
        <button className={t.light} type="button" aria-label={`Remove stop ${index+2}`} onClick={()=>setRows(rows.filter(r=>r.id!==id))}>Remove</button>
      </div>
      {TRIP_ITEMS.map(([key,label])=><label className={t.stopItem} key={key}>{label}
        <input className={`${t.input} ${t.num}`} type="number" min={0} max={999} step={1} placeholder="0" name={`stop_${id}_${key}`} defaultValue={stop.items[key]}/>
      </label>)}
    </fieldset>)}
    {rows.length < cities.length-2 && <button type="button" className={t.light} onClick={()=>setRows([...rows,{id:next.current++,stop:{city:'',items:{}}}])}>+ Add location</button>}
    <small>Each stop has its own item counts. The return starts at the last hub.</small>
  </div>;
}
