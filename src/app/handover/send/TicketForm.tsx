"use client";

import { createContext, useContext, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { sendCards } from "../actions";
import { recipientVersion, validProfile, type Profile, type TicketReview } from "./recipient";
import styles from "../form.module.css";
import s from "./arrival.module.css";
import FoIssueFields from "./FoIssueFields";

const Selection = createContext<{
  ticket: TicketReview;
  person?: Profile;
  select: (id: string) => void;
} | null>(null);

export function TicketIssueFields() {
  const { person } = useContext(Selection)!;
  return person?.role === "fo" ? <FoIssueFields key={person.id} /> : null;
}

export function TicketRecipient() {
  const { ticket, person, select } = useContext(Selection)!;
  const [query, setQuery] = useState("");
  const picker = useRef<HTMLDetailsElement>(null);
  const words = query.trim().toLowerCase().split(/\s+/);
  const summary = person ? (
    <>
      <strong>{person.name || "Name missing"}</strong> — {person.email || "Email not provided"}
    </>
  ) : (
    "Select an active FO or IFO"
  );
  return (
    <div className={styles.field}>
      <span className={styles.label}>Send to ({person?.role.toUpperCase() || "FO / IFO"})</span>
      <div className={styles.control}>
        <input type="hidden" name="recipientRole" value={person?.role || ""} />
        <input type="hidden" name="recipient" value={person?.id || ""} />
        {ticket.editable ? (
          <details
            ref={picker}
            className={s.picker}
            data-dropdown
            onToggle={(e) => {
              if (e.currentTarget.open) e.currentTarget.querySelector("input")?.focus();
              else setQuery("");
            }}
          >
            <summary>{summary}</summary>
            <input
              type="search"
              aria-label="Search FO or IFO"
              placeholder="Search by name, email or mobile"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault();
                if (e.key === "Escape") picker.current!.open = false;
              }}
            />
            <div className={s.list}>
              {ticket.options
                .filter((p) =>
                  words.every((w) => `${p.name} ${p.email} ${p.phone}`.toLowerCase().includes(w)),
                )
                .map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={p.id === person?.id}
                    onClick={() => {
                      select(p.id);
                      picker.current!.open = false;
                      picker.current!.querySelector("summary")?.focus();
                    }}
                  >
                    <strong>
                      {p.name || "Name missing"} · {p.role.toUpperCase()}
                      {p.id === ticket.bookedId && " · Booked"}
                    </strong>
                    <span>
                      {p.email || "Email not provided"}
                      {p.phone && ` · ${p.phone}`}
                    </span>
                  </button>
                ))}
            </div>
            <small>No match? Check Manage people for an active FO or IFO.</small>
          </details>
        ) : (
          <strong>{summary}</strong>
        )}
        {(!person || !validProfile(person)) && (
          <span className={styles.error}>
            A valid name and email are required. Choose the correct profile or update Manage people and
            reload.
          </span>
        )}
        {person && person.id !== ticket.bookedId && (
          <span className={styles.hint}>
            Changing recipient from {ticket.bookedName}. The ticket updates only after sending.
          </span>
        )}
      </div>
    </div>
  );
}

export default function TicketForm({ ticket, children }: { ticket: TicketReview; children: ReactNode }) {
  const [id, setId] = useState(ticket.bookedId);
  const person = ticket.options.find((p) => p.id === id);
  const [review, setReview] = useState<{ person: Profile; location: string; data: FormData }>();
  const [pending, start] = useTransition();
  const [checked, setChecked] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const sending = useRef(false);
  useEffect(() => {
    if (review) dialog.current?.showModal();
    else dialog.current?.close();
  }, [review]);
  function select(next: string) {
    setId(next);
    const hub = form.current?.querySelector<HTMLSelectElement>("select[name=hub]");
    const home = ticket.options.find((p) => p.id === next)?.hub;
    if (hub) hub.value = home && [...hub.options].some((o) => o.value === home) ? home : "";
  }
  return (
    <Selection.Provider value={{ ticket, person, select }}>
      <form
        ref={form}
        className={styles.form}
        action={sendCards}
        inert={pending}
        onSubmit={(event) => {
          event.preventDefault();
          if (pending || review) return;
          if (!person || !validProfile(person)) {
            const picker = event.currentTarget.querySelector<HTMLDetailsElement>("details[data-dropdown]");
            if (picker) {
              picker.open = true;
              picker.querySelector("input")?.focus();
            }
            return;
          }
          const data = new FormData(event.currentTarget);
          const hub = event.currentTarget.querySelector<HTMLSelectElement>("select[name=hub]")!;
          data.set("ticketReview", ticket.version);
          data.set("confirmedRecipient", recipientVersion(person, hub.value));
          setChecked(false);
          setReview({ data, person, location: hub.selectedOptions[0].text });
        }}
      >
        {children}
      </form>
      <dialog
        ref={dialog}
        className={s.dialog}
        aria-labelledby="confirm-recipient"
        onCancel={(e) => {
          if (pending) e.preventDefault();
          else setReview(undefined);
        }}
      >
        {review && (
          <>
            <h2 id="confirm-recipient">Confirm before sending</h2>
            {(review.person.id !== ticket.bookedId || review.person.name !== ticket.bookedName) && (
              <p className={s.changed}>
                <strong>Recipient changed</strong>
                <br />
                {ticket.bookedName} → {review.person.name}
              </p>
            )}
            <dl className={s.facts}>
              <dt>{review.person.role.toUpperCase()} name</dt>
              <dd>{review.person.name}</dd>
              <dt>Email ID</dt>
              <dd>{review.person.email}</dd>
              <dt>Mobile</dt>
              <dd>{review.person.phone || "Not provided"}</dd>
              <dt>Location</dt>
              <dd>{review.location}</dd>
              <dt>Rigs</dt>
              <dd>{ticket.rigs.join(", ")}</dd>
            </dl>
            <label className={s.check}>
              <input
                type="checkbox"
                checked={checked}
                disabled={pending}
                onChange={(e) => setChecked(e.target.checked)}
              />
              I verified the recipient’s name and email.
            </label>
            <div className={s.buttons}>
              <button
                type="button"
                disabled={!checked || pending}
                onClick={() => {
                  if (!checked || sending.current) return;
                  sending.current = true;
                  start(async () => {
                    try {
                      await sendCards(review.data);
                    } finally {
                      sending.current = false;
                      setReview(undefined);
                    }
                  });
                }}
              >
                {pending ? "Sending…" : "Confirm and send assets"}
              </button>
              <button type="button" disabled={pending} onClick={() => setReview(undefined)}>
                Go back
              </button>
            </div>
          </>
        )}
      </dialog>
    </Selection.Provider>
  );
}
