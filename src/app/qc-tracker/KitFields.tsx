"use client";

import { useEffect, useRef, useState } from "react";
import s from "./tracker.module.css";

type Kit = { key: string; name: string; perRig: number };

/**
 * Kit counts for a booking. Each count follows "Number of rigs" in the same form
 * until someone types in it; after that it keeps the typed number.
 */
export default function KitFields({ kit, initial, touched, suffix = "", rigsName = "rigs" }: {
  kit: Kit[]; initial: number[]; touched: boolean; suffix?: string; rigsName?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [values, setValues] = useState(initial.map(String));
  const typed = useRef<boolean[]>(kit.map(() => touched));

  useEffect(() => {
    const rigs = box.current?.closest("form")?.querySelector<HTMLInputElement>(`input[name="${rigsName}"]`);
    if (!rigs) return;
    const follow = () => {
      const n = Number(rigs.value);
      if (!Number.isInteger(n) || n < 0) return;
      setValues((prev) => prev.map((v, i) => (typed.current[i] ? v : String(kit[i].perRig * n))));
    };
    rigs.addEventListener("input", follow);
    return () => rigs.removeEventListener("input", follow);
  }, [kit, rigsName]);

  return (
    <div ref={box} className={s.kitInputs}>
      {kit.map((k, i) => (
        <label key={k.key} className={s.field}>
          {k.name}
          <input
            name={`kit_${k.key}${suffix}`}
            type="number"
            min={0}
            max={200}
            required
            value={values[i]}
            onChange={(e) => {
              typed.current[i] = true;
              const v = e.target.value;
              setValues((prev) => prev.map((p, j) => (j === i ? v : p)));
            }}
          />
        </label>
      ))}
    </div>
  );
}
