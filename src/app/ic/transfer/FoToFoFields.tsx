"use client";

import { useRef, useState, type ReactNode } from "react";
import styles from "../../handover/form.module.css";
import SearchSelect from "./SearchSelect";

export interface OverdueItem {
  id: string;
  type: string; // "SD card", "Mobile"…
  tag: string; // Asset Tag, or the item ID when there is none
  city: string;
  since: string; // formatted, e.g. "17 Nov 2026, 6:40 pm"
  held: string; // "5 hours", "3 days"
  hoursAgo: number;
  overdue: boolean; // held 48h+ (shown in red)
  receipt: string; // batch the FO received it on ("" when unknown)
}

/**
 * Items + Send to (person), for the "Transfer between FOs" section of the IC Transfer page (see
 * app/ic/actions.ts's transferFoToFo). Items are typed/scanned IDs, not picked off a scan box tied to
 * one hub's in-stock list — these items are already with an FO somewhere, not in Bangalore stock, so
 * there's no single "current location" list to scan against here. The server validates that each one
 * is actually "with_fo" before moving it.
 *
 * When `overdueItems` is given (a "From" FO was picked above — see FromFoPicker.tsx and page.tsx),
 * this also shows a checklist of ALL that FO's current items (not only ones past 48h — a 0-48h item
 * is still worth seeing and moving), each with its own checkbox — ticking one writes its id into the
 * Items box below instead of typing/scanning it. Items held 48h+ are flagged "Overdue".
 *
 * When `lockedCity` is given, the recipient must be in that same city (the "From" FO's city) — the
 * City dropdown becomes a fixed label instead of a choice, and the Name dropdown only lists FOs there.
 */
export default function FoToFoFields({
  fos,
  cities: allCities,
  overdueItems,
  lockedCity,
  excludeId,
  receipts,
}: {
  /** Every active city (from the hubs list). */
  cities: string[];
  fos: { id: string; name: string; city: string }[];
  overdueItems?: OverdueItem[];
  lockedCity?: string;
  excludeId?: string;
  /** The From FO's receipts, shown under their items. */
  receipts?: ReactNode;
}) {
  const [recipient, setRecipient] = useState("");
  const [pickedCity, setCity] = useState("");
  // The city picked at the top always wins (the page reloads with it, so this follows it).
  const city = lockedCity || pickedCity;
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const taRef = useRef<HTMLTextAreaElement>(null);

  const cities = allCities;
  const fosInCity = fos.filter((f) => f.city === city && f.id !== excludeId);

  const toggleItem = (id: string, on: boolean) => {
    const ta = taRef.current;
    if (!ta) return;
    const lines = ta.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const set = new Set(lines);
    if (on) set.add(id);
    else set.delete(id);
    ta.value = [...set].join("\n");
    setChecked(new Set(set));
  };

  const allChecked = !!overdueItems?.length && overdueItems.every((i) => checked.has(i.id));
  const toggleAll = () => {
    const ta = taRef.current;
    if (!ta || !overdueItems) return;
    if (allChecked) {
      ta.value = "";
      setChecked(new Set());
    } else {
      ta.value = overdueItems.map((i) => i.id).join("\n");
      setChecked(new Set(overdueItems.map((i) => i.id)));
    }
  };

  return (
    <>
      {overdueItems && (
        <div className={styles.field}>
          <label className={styles.label}>Items with this FO</label>
          <div className={styles.control}>
            {overdueItems.length === 0 ? (
              <p className={styles.hint}>Nothing currently with this FO.</p>
            ) : (
              <>
                <p className={styles.hint} style={{ marginBottom: 6 }}>
                  {overdueItems.length} item{overdueItems.length === 1 ? "" : "s"} currently with this FO
                  ({overdueItems.filter((i) => i.overdue).length} in red: held more than 48 hours).
                  Tick the ones to move — they&apos;re added to Items below.
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, fontWeight: 600 }}>
                  <input type="checkbox" checked={allChecked} onChange={() => toggleAll()} />
                  Select all
                </label>
                <div style={{ maxHeight: 360, overflow: "auto", border: "1px solid var(--border, #e2e8f0)", borderRadius: 8 }}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th aria-label="Select" />
                        <th>Date</th>
                        <th>Item type</th>
                        <th>Item tag</th>
                        <th>City</th>
                        <th>Timeline</th>
                        <th>Receipt</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overdueItems.map((item) => {
                        const red = item.overdue ? { color: "var(--error-text)", fontWeight: 600 } : undefined;
                        return (
                          <tr
                            key={item.id}
                            style={item.overdue ? { background: "var(--error-bg)" } : undefined}
                            title={item.overdue ? "Held more than 48 hours" : undefined}
                          >
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Move ${item.tag}`}
                                checked={checked.has(item.id)}
                                onChange={(e) => toggleItem(item.id, e.target.checked)}
                              />
                            </td>
                            <td style={{ whiteSpace: "nowrap", ...red }}>{item.since}</td>
                            <td style={red}>{item.type}</td>
                            <td style={red}>{item.tag}</td>
                            <td style={red}>{item.city}</td>
                            <td style={{ whiteSpace: "nowrap", ...red }}>{item.held}</td>
                            <td style={{ whiteSpace: "nowrap" }}>
                              {item.receipt ? (
                                <a href={`/handover/receipt/${encodeURIComponent(item.receipt)}`}>View</a>
                              ) : (
                                "—"
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {receipts}

      <div className={styles.field}>
        <label className={styles.label} htmlFor="foScanned">
          Items
        </label>
        <div className={styles.control}>
          <textarea
            id="foScanned"
            name="scanned"
            ref={taRef}
            rows={6}
            className={styles.textarea}
            placeholder="Type or scan item IDs here, one per line — or tick items above."
            required
          />
          <p className={styles.hint}>Only items currently with an FO can be moved this way.</p>
        </div>
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="foRecipientCity">
          Send to (person)
        </label>
        <div className={styles.control}>
          {/* Same layout as "From (field officer)" above: city, then the FO's name (type to search). */}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <select
              id="foRecipientCity"
              value={city}
              // The city chosen at the top fixes this one.
              disabled={!!lockedCity}
              title={lockedCity ? "Same city as above" : undefined}
              onChange={(e) => {
                setCity(e.target.value);
                setRecipient("");
              }}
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
                name="recipient"
                options={fosInCity}
                value={recipient}
                onChange={setRecipient}
                placeholder={city ? "Type or pick a field officer" : "Pick a city first"}
                disabled={!city}
                required
                ariaLabel="Send to field officer"
              />
            </div>
          </div>
          {lockedCity && <p className={styles.hint}>City is fixed to {lockedCity}, the same as above.</p>}
          <p className={styles.hint}>Moves straight away. The person receiving gets a receipt email with a Moves directly to this FO — happens immediately, no confirmation needed from either side.quot;Yes, I acknowledgeMoves directly to this FO — happens immediately, no confirmation needed from either side.quot; button.</p>
        </div>
      </div>
    </>
  );
}