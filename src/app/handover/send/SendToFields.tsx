"use client";

import { useState } from "react";
import styles from "../form.module.css";

export interface PersonGroup {
  role: string;
  label: string;
  people: { id: string; label: string; city?: string }[];
}

// A name typed by hand (not in People). Listed internal people are the "internal" group.
const INTERNAL = "typed_internal";

/**
 * "Send to": the person AND the location, both required. The person is picked in two steps (category,
 * then a person from it) so the list stays short. Choosing "Internal" swaps the person dropdown for a
 * free-text name field, submitted separately as `internalName` — there's no matching row in People for
 * a typed name, so the card is recorded as "With internal" and shows under that name directly.
 * The location is never filled in for you: it starts empty and has to be chosen every time, because an
 * FO or IFO may be working away from their own hub.
 * Field officers: a City list appears too, so the long FO list can be narrowed to one city first.
 */
export default function SendToFields({
  groups,
  hubs,
  allowInternal = true,
  bangalore,
  rigTeam,
  productivityTeam,
  alwaysBangalore = false,
  initial,
}: {
  groups: PersonGroup[];
  hubs: { id: string; name: string }[];
  allowInternal?: boolean;
  bangalore?: { id: string; name: string }; // QC and hardware teams always work here
  rigTeam?: { id: string; name: string }; // the rig team's own location
  productivityTeam?: { id: string; name: string }; // the productivity team's own location — a separate
  // hub from the rig team's, even though both sub-teams share the same "rig" role (see lib/rig-hub.ts)
  initial?: { role: string; person: string; hub: string }; // chosen already (QC checkout handover)
  alwaysBangalore?: boolean; // the sender is the QC or hardware team: every send stays at Bangalore
}) {
  const [role, setRole] = useState(initial?.role ?? "");
  const [person, setPerson] = useState(initial?.person ?? "");
  const [internalName, setInternalName] = useState("");
  const [hub, setHub] = useState(initial?.hub ?? "");
  const [city, setCity] = useState("");
  const [subTeam, setSubTeam] = useState("rig");
  const isInternal = role === INTERNAL;
  const isRig = role === "rig";
  const isFo = role === "fo";
  const all = groups.find((g) => g.role === role)?.people ?? [];
  // FO only: the cities the field officers are in, and the list narrowed to the chosen city.
  const cities = isFo ? [...new Set(all.map((p) => p.city || "").filter(Boolean))].sort((a, b) => a.localeCompare(b)) : [];
  const people = isFo && city ? all.filter((p) => p.city === city) : all;
  // Which team's hub applies right now, when the category is "rig".
  const teamHub = subTeam === "productivity" ? productivityTeam : rigTeam;
  const teamLabel = subTeam === "productivity" ? "Productivity team" : "Rig team";
  // How "Send to (location)" is filled: picked from the list, fixed to Bangalore, or impossible (no team hub).
  const hubMode: "pick" | "bangalore" | "missing" =
    isRig && !teamHub ? "missing" : bangalore && (alwaysBangalore || role === "qc" || role === "hardware") ? "bangalore" : "pick";

  return (
    <>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={isInternal ? "internalName" : "recipient"}>
          Send to (person)
        </label>
        <div className={styles.control}>
          <div className={styles.pair}>
            <select
              aria-label="Category"
              value={role}
              required
              onChange={(e) => {
                const newRole = e.target.value;
                setRole(newRole);
                setPerson(""); // a person from the old category must not stay selected
                setInternalName("");
                setCity("");
                // Rig team: default the location to their own hub, but it stays a normal, changeable dropdown.
                if (newRole === "rig" && rigTeam) setHub(rigTeam.id);
              }}
            >
              <option value="">Select a category</option>
              {groups.map((g) => (
                <option key={g.role} value={g.role}>
                  {g.label} ({g.people.length})
                </option>
              ))}
              {allowInternal && <option value={INTERNAL}>Other internal person (type a name)</option>}
            </select>
            {/* The category the person was chosen under (e.g. "qc"), for people who also have a secondary role.
                Always rendered (disabled = not sent) so changing the category never inserts a node next to the
                selects: browsers/extensions that wrap <select> in their own elements made that insert crash. */}
            <input type="hidden" name="recipientRole" value={role} disabled={isInternal || !role} />
            {/* The person list and the typed-name box are BOTH always rendered, one hidden and disabled (so not
                sent or validated). Swapping one for the other would remove/insert nodes right next to the selects,
                which crashes React in browsers/extensions that wrap each <select> in their own elements. */}
            <select
              id="recipient"
              name="recipient"
              aria-label="Person"
              value={person}
              required
              hidden={isInternal}
              disabled={!role || isInternal}
              onChange={(e) => setPerson(e.target.value)}
            >
              <option value="">
                {!role ? "Choose a category first" : isFo && city ? `Select a field officer in ${city} (${people.length})` : "Select a person"}
              </option>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            {allowInternal && (
              <input
                id="internalName"
                name="internalName"
                type="text"
                value={internalName}
                onChange={(e) => setInternalName(e.target.value)}
                placeholder="Enter the person's name"
                required={isInternal}
                hidden={!isInternal}
                disabled={!isInternal}
                autoComplete="off"
              />
            )}
          </div>
          {/* Rig team picker and FO City list: always rendered, hidden (and disabled, so not sent) when they don't
              apply, for the same reason as above — never insert or remove nodes around a <select>. */}
          <div className={styles.pair} style={{ marginTop: 8 }} hidden={!isRig}>
              <select
                aria-label="Which team: Rig team or Productivity team"
                name="sub_team"
                value={subTeam}
                required
                disabled={!isRig}
                onChange={(e) => {
                  const next = e.target.value;
                  setSubTeam(next);
                  // Each team works out of its own hub — switch the location to match, same as picking the category does.
                  const nextHub = next === "productivity" ? productivityTeam : rigTeam;
                  if (nextHub) setHub(nextHub.id);
                }}
              >
                <option value="rig">Rig team</option>
                <option value="productivity">Productivity team</option>
              </select>
              <span className={styles.hint} style={{ alignSelf: "center", margin: 0 }}>
                Same role — choose which team this is actually going to today.
              </span>
          </div>
          <div className={styles.pair} style={{ marginTop: 8 }} hidden={!(isFo && cities.length > 0)}>
              <select
                aria-label="City of the field officer"
                value={city}
                disabled={!(isFo && cities.length > 0)}
                onChange={(e) => {
                  setCity(e.target.value);
                  setPerson(""); // pick again from the shorter list
                }}
              >
                <option value="">All cities ({all.length} FOs)</option>
                {cities.map((c) => (
                  <option key={c} value={c}>
                    {c} ({all.filter((p) => p.city === c).length})
                  </option>
                ))}
              </select>
              <span className={styles.hint} style={{ alignSelf: "center", margin: 0 }}>
                Choose the city first to shorten the FO list.
              </span>
          </div>
          <p className={styles.hint}>
            {isInternal ? (
              <>Recorded as &quot;With internal&quot;, under the name you type. Receive it back the same way as any other item.</>
            ) : (
              <>
                IM: waits to be received. IFO: traveling. FO: with the field officer. Rig: with the rig team. QC /
                Hardware: with that team.
              </>
            )}
          </p>
        </div>
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="hub">
          Send to (location)
        </label>
        <div className={styles.control}>
          {/* The location list is always rendered (hidden + disabled when the location is fixed or missing) and
              comes first, so the alternatives below are only ever added/removed AFTER it — never right next to it
              as a replacement, which crashes in browsers that wrap <select> in their own elements. */}
          <select
            id={hubMode === "pick" ? "hub" : undefined}
            name="hub"
            value={hub}
            required
            hidden={hubMode !== "pick"}
            disabled={hubMode !== "pick"}
            onChange={(e) => setHub(e.target.value)}
          >
            <option value="">Select a location</option>
            {hubs.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
          <input type="hidden" name="hub" value={bangalore?.id ?? ""} disabled={hubMode !== "bangalore"} />
          {hubMode === "missing" ? (
            <p className={styles.error}>
              No &quot;{teamLabel}&quot; hub found. Add one in Manage hubs (named &quot;{teamLabel}&quot;, or starting with{" "}
              &quot;{subTeam === "productivity" ? "Productivity" : "Rig team"}&quot;) before sending to the {subTeam === "productivity" ? "productivity" : "rig"} team.
            </p>
          ) : hubMode === "bangalore" ? (
            <>
              <strong id="hub">{bangalore?.name}</strong>
              <p className={styles.hint}>The QC and hardware teams always work at {bangalore?.name}.</p>
            </>
          ) : (
            <p className={styles.hint}>
              Where the items will be recorded. Choose it every time: it is not filled in from the person, because they
              may be working at another hub.
            </p>
          )}
        </div>
      </div>
    </>
  );
}