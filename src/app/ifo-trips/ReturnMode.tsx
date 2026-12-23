"use client";

import { useEffect, useRef, useState } from "react";
import t from "./trip.module.css";

/** "Return by": when the going trip is by cab, the return is by cab only (user 2026-12-21). */
export default function ReturnMode() {
  const ref = useRef<HTMLSelectElement>(null);
  const [cabOnly, setCabOnly] = useState(false);
  const [value, setValue] = useState("flight");

  useEffect(() => {
    const form = ref.current?.form;
    if (!form) return;
    const sync = () => {
      const going = (form.elements.namedItem("mode") as HTMLSelectElement | null)?.value;
      setCabOnly(going === "cab");
    };
    sync();
    form.addEventListener("change", sync);
    return () => form.removeEventListener("change", sync);
  }, []);

  return (
    <label className={t.label}>
      Return by
      <select ref={ref} className={t.input} name="ret_mode" value={cabOnly ? "cab" : value} onChange={(e) => setValue(e.target.value)}>
        {!cabOnly && <option value="flight">Flight</option>}
        <option value="cab">Cab only{cabOnly ? " (going by cab)" : ""}</option>
      </select>
    </label>
  );
}
