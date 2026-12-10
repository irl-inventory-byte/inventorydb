"use client";

import { useRouter } from "next/navigation";
import { useMemo } from "react";
import styles from "../../handover/form.module.css";
import SearchSelect from "./SearchSelect";

export interface FromFoOption {
  id: string;
  name: string;
  city: string;
}

/**
 * The "From" picker at the top of Transfer between FOs: City, then the FO's name (type to search).
 * Both reload the page (/ic/transfer?fromCity=&from=): the city fixes the "Send to" city below, and the
 * FO's items are worked out on the server.
 */
export default function FromFoPicker({
  fos,
  cities: allCities,
  defaultCity,
  defaultFrom,
}: {
  /** Every active city (from the hubs list). */
  cities: string[];
  fos: FromFoOption[];
  defaultCity: string;
  defaultFrom: string;
}) {
  const router = useRouter();
  const city = defaultCity;

  const cities = allCities;
  const filtered = useMemo(() => fos.filter((f) => f.city === city), [fos, city]);

  const go = (params: Record<string, string>) =>
    router.push(`/ic/transfer?${new URLSearchParams(Object.entries(params).filter(([, v]) => v))}`, { scroll: false });

  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
      <select
        value={city}
        onChange={(e) => go({ fromCity: e.target.value })}
        aria-label="From city"
        style={{ flex: "1 1 220px" }}
      >
        <option value="">Select a city</option>
        {cities.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>

      <div style={{ flex: "1 1 260px" }}>
        <SearchSelect
          key={city}
          name="from"
          options={filtered}
          value={defaultFrom}
          onChange={(id) => id && go({ fromCity: city, from: id })}
          placeholder={city ? "Type or pick a field officer" : "Pick a city first"}
          disabled={!city}
          ariaLabel="From field officer"
        />
      </div>

      {(defaultFrom || defaultCity) && (
        <a href="/ic/transfer" className={styles.hint}>
          Clear
        </a>
      )}
    </div>
  );
}
