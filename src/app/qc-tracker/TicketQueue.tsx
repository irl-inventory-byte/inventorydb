"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode, type SyntheticEvent } from "react";
import { saveTicket } from "./actions";
import s from "./tracker.module.css";

type Feedback = { failed: boolean; message: string; reassignId?: string };

const PrepContext = createContext<{
  ticket: string | null;
  show: (id: string | null) => void;
  pending: boolean;
  feedback?: Feedback;
} | null>(null);

export function QcPrepButtons({ started, reassign }: { started: boolean; reassign?: boolean }) {
  const queue = useContext(PrepContext);
  return <div className={s.prepActions}>
    <button type="button" className={s.tkGhost} disabled={queue?.pending} onClick={() => queue?.show(null)}>Cancel</button>
    <button type="submit" className={s.tkBtn} disabled={queue?.pending}>{!started ? "Start preparing" : reassign ? "Update" : "Mark ready"}</button>
  </div>;
}

export function PrepDialog({ id, name, prepared, replacement, quick, reassign, returnedRig, children }: {
  id: string; name: string; prepared: boolean; replacement?: boolean; quick?: boolean; reassign?: boolean; returnedRig?: string; children: ReactNode;
}) {
  const title = returnedRig ? `${replacement ? "Edit reservation for" : "Reassign"} ${returnedRig}` : reassign ? "Reassign IC numbers" : "Prepare rigs";
  const queue = useContext(PrepContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = queue?.ticket === id;
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = "hidden";
    el.showModal();
    return () => {
      root.style.overflow = previous;
      el.close();
    };
  }, [open]);
  return <>
    {returnedRig ? <button type="button" className={s.rigMove} aria-label={title} aria-haspopup="dialog"
      onClick={() => queue?.show(id)}>{replacement ? "Edit" : "Reassign"}</button>
      : (quick || prepared) && <button type="button" className={s.tkBtn} aria-haspopup="dialog" onClick={() => queue?.show(id)}>{reassign ? title : replacement ? "Assign replacement" : prepared ? "Continue preparation" : title}</button>}
    <dialog ref={dialog} className={`${s.issuedDialog} ${s.prepDialog}`} aria-label={`${title} for ${name}`}
      onCancel={e => { e.preventDefault(); if (!queue?.pending) queue?.show(null); }}>
      <div className={s.prepHeading}>
        <strong>{title}</strong>
        {!quick && <button type="button" aria-label="Close rig preparation" disabled={queue?.pending} onClick={() => queue?.show(null)}>×</button>}
      </div>
      <div className={s.ticketBody} key={quick && open ? "editing" : "idle"}>
        {open && (queue.pending || queue.feedback) && <div className={`${s.prepFeedback} ${queue.feedback?.failed ? s.alert : s.bandOk}`}
          role={queue.feedback?.failed ? 'alert' : 'status'}>{queue.pending ? 'Saving…' : queue.feedback?.message}</div>}
        {(!returnedRig || open) && children}
        {!quick && <button type="button" disabled={queue?.pending} className={s.tkGhost} onClick={() => queue?.show(null)}>Back to ticket</button>}
      </div>
    </dialog>
  </>;
}

/** Keep the queue mounted even when a saved ticket moves to a different section. */
export default function TicketQueue({ children }: { children: ReactNode }) {
  const [feedback, setFeedback] = useState<Feedback>();
  const [ticket, setTicket] = useState<string | null>(null);
  function show(id: string | null) {
    setFeedback(undefined);
    setTicket(id);
  }
  const [pending, start] = useTransition();
  const active = useRef<{details: HTMLElement; top: number; y: number} | null>(null);

  useEffect(() => {
    if (!feedback || feedback.failed || feedback.reassignId) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  // The last physical return moves the ticket to To prepare. A search for
  // the old IC may hide it, so keep a direct link if it isn't on this page.
  useLayoutEffect(() => {
    const id = feedback?.reassignId;
    if (pending || !id) return;
    const card = document.getElementById(`reassign-${id}`);
    if (card) {
      card.scrollIntoView({block: "center"});
      setFeedback(undefined);
      if (!card.hasAttribute("data-individual")) setTicket(id);
    }
  }, [pending, feedback]);

  useLayoutEffect(() => {
    const saved = active.current;
    if (pending || !saved) return;
    active.current = null;
    // Anchor an open card even after priority sorting. When it leaves this
    // section (e.g. Mark ready), stay at the same point in the original list.
    if (Math.abs(window.scrollY - saved.y) > 2) return;
    if (saved.details.isConnected && (!saved.details.matches("details") || saved.details.hasAttribute("open"))) {
      window.scrollBy({top: saved.details.getBoundingClientRect().top - saved.top, behavior: "instant"});
    }
  }, [pending, feedback]);

  function submit(event: SyntheticEvent<HTMLDivElement>) {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const action = form.dataset.ticketAction;
    const details = form.closest<HTMLElement>(`details.${s.ticketDetails}, .${s.rigActions}`);
    if (!action || !details) return; // Other forms, including the issued dialog, retain their own navigation.
    event.preventDefault();
    if (active.current) return;
    const data = new FormData(form, (event.nativeEvent as SubmitEvent).submitter);
    active.current = {details, top: details.getBoundingClientRect().top, y: window.scrollY};
    if (action === 'startPrep') show(String(data.get('id')));
    else setFeedback(undefined);
    start(async () => {
      const result = await saveTicket(action, data);
      start(() => {
        if (action === 'startPrep' && result.failed) setTicket(null);
        if (action === 'prepareBooking' && !result.failed && data.get('ready') === '1') setTicket(null);
        if (action === 'assignReturnedRig' && !result.failed) setTicket(null);
        setFeedback(action === 'startPrep' && !result.failed ? undefined : result);
      });
    });
  }

  return <div className={s.ticketQueue} onSubmitCapture={submit} aria-busy={pending}>
    <PrepContext.Provider value={{ticket, show, pending, feedback}}>{children}</PrepContext.Provider>
    {!ticket && (pending || feedback) && <div className={s.ticketNotice}>
      <div className={feedback?.failed ? s.alert : s.bandOk} role={feedback?.failed ? "alert" : "status"}>
        {pending ? "Saving…" : feedback?.message}
        {!pending && feedback?.reassignId && <a href={`/qc-tracker?view=qc&from=&to=#reassign-${encodeURIComponent(feedback.reassignId)}`}>Reassign IC numbers</a>}
        {!pending && <button type="button" aria-label="Dismiss message" onClick={() => setFeedback(undefined)}>×</button>}
      </div>
    </div>}
  </div>;
}
