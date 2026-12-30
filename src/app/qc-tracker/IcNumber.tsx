"use client";

import s from "./tracker.module.css";

export default function IcNumber({ id, number, required, autoFocus }: { id: string; number: number; required?: boolean; autoFocus?: boolean }) {
  return (
    <label className={s.icField}>
      <span aria-hidden="true">IC-</span>
      <input
        autoFocus={autoFocus}
        required={required}
        name="rig"
        defaultValue={id.replace(/^IC-/i, "")}
        aria-label={`Rig ${number} IC number, digits only`}
        inputMode="numeric"
        pattern="[0-9]+"
        autoComplete="off"
        placeholder="123"
        onChange={(event) => {
          const input = event.currentTarget;
          // Accept a pasted full ID, but never turn a mixed code into a different rig.
          const digits = input.value.trim().replace(/^IC-/i, "");
          input.value = /^[0-9]*$/.test(digits) ? digits : input.dataset.previous ?? input.defaultValue;
          input.dataset.previous = input.value;
        }}
      />
    </label>
  );
}
