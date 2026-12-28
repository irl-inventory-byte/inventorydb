"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { sendCards, sendFromDesk, type ArrivalPrompt } from "../actions";
import styles from "../form.module.css";
import s from "./arrival.module.css";

import TicketForm from "./TicketForm";
import type {TicketReview} from "./recipient";

export default function SendForm({desk, children, ticket}: {desk:boolean; children:ReactNode; ticket?:TicketReview}) {
  if(ticket) return <TicketForm key={ticket.version} ticket={ticket}>{children}</TicketForm>;
  return <RegularSend desk={desk}>{children}</RegularSend>;
}

function RegularSend({desk, children}: {desk:boolean; children:ReactNode}) {
  const [pending,start] = useTransition();
  const [review,setReview] = useState<{ticket:ArrivalPrompt; data:FormData}>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    if (review) dialog.current?.showModal();
    else dialog.current?.close();
  },[review]);

  function submit(data:FormData) {
    start(async()=>{
      const ticket = await sendFromDesk(data);
      if (ticket) setReview({ticket,data});
    });
  }

  return <>
    <form action={sendCards} className={styles.form} aria-busy={pending} inert={pending}
      onSubmit={event=>{
        if (!desk) return;
        if (pending || review) {event.preventDefault();return;}
        const data = new FormData(event.currentTarget);
        if (data.get("recipientRole") !== "fo" || data.get("internalName")) return;
        event.preventDefault();
        submit(data);
      }}>
      {children}
    </form>
    {desk && <dialog className={s.dialog} ref={dialog} aria-labelledby="arrival-heading"
      onCancel={e=>{if (pending) e.preventDefault(); else setReview(undefined);}}>
      {review && <>
        <h2 id="arrival-heading">FO reporting pending</h2>
        <strong>{review.ticket.fo}</strong>
        <p>Scheduled: {review.ticket.scheduled} IST<br/>Ticket: {review.ticket.id}</p>
        <p>Ready rigs: <b>{review.ticket.rigs.join(", ")}</b></p>
        <p>Has this FO arrived? Confirming records their arrival and sends all items in this scan.</p>
        <div className={s.buttons}>
          <button type="button" disabled={pending} onClick={()=>{
            review.data.set("qcBooking",review.ticket.id);
            review.data.set("arrivalVersion",review.ticket.version);
            submit(review.data);
          }}>{pending ? "Sending…" : "Mark FO Reported & Continue"}</button>
          <button type="button" disabled={pending} onClick={()=>setReview(undefined)}>Back to scan</button>
        </div>
      </>}
    </dialog>}
  </>;
}
