"use client";
import { useEffect, useRef } from "react";

/** Put inside a GET filter form: any dropdown, date or time change applies the filters at once. */
export default function AutoSubmit() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const onChange = (e: Event) => {
      const el = e.target as HTMLInputElement;
      // Keep a valid range when moving either endpoint past the other.
      if (el.type === "date" && (el.name === "from" || el.name === "to")) {
        const other = form.elements.namedItem(el.name === "from" ? "to" : "from");
        if (other instanceof HTMLInputElement && el.value &&
            (!other.value || (el.name === "from" ? el.value > other.value : el.value < other.value))) {
          other.value = el.value;
        }
      }
      if (el.tagName === "SELECT" || ["date", "time"].includes(el.type)) form.requestSubmit();
    };
    form.addEventListener("change", onChange);
    return () => form.removeEventListener("change", onChange);
  }, []);
  return <span ref={ref} hidden />;
}
