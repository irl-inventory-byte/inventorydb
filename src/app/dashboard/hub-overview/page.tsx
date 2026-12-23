import Link from "next/link";
import { MAP_PINS } from "@/lib/hub-pins";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import { ITEM_TYPE_LABELS, ROLE_LABELS, STATUS_LABELS, one } from "@/lib/labels";
import { istTimestamp } from "@/lib/time";
import { readHubSheet, rowForCity, parseLatLng, type HubField, type HubSection } from "@/lib/hub-sheet";
import type { Role, Status } from "@/lib/schema";
import { HUB_ROOMS, canUploadTo, uploadCities } from "@/lib/hub-photos";
import PhotoUpload from "./PhotoUpload";
import { deleteHubPhoto } from "./actions";
import { n } from "../charts";
import styles from "../dashboard.module.css";
import s from "./hub-overview.module.css";

/** "2026-12-18T…" → "18 Dec 2026". */
const formatDay = (ts: string) => {
  const d = new Date(`${ts.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? ts.slice(0, 10) : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
};



/**
 * Hub Overview: one city's hub at a glance. Every role can view; IMs (own city) and admins can add
 * and remove room photos. Details people keep by hand
 * (address, owner, rent, team, facilities, photos, audits) come from the hub Google Sheet
 * (lib/hub-sheet.ts); stock, FOs, IMs and check-in/out numbers come from the app's own data.
 */

const CCTV_AUDIT_URL = "https://web.ezykam.com/login";
const INSIGHT_DAYS = 30;
const OUT_STATUSES: ReadonlySet<string> = new Set(["with_fo", "traveling", "pending", "with_internal", "with_rig"]);

const urlsIn = (v: string) => v.match(/https?:\/\/[^\s,]+/gi) ?? [];
/** Start of the insights window, as an IST timestamp. */
function insightStart(): string {
  return istTimestamp(new Date(Date.now() - INSIGHT_DAYS * 24 * 3600 * 1000));
}

const hourLabel = (h: number) => `${h % 12 || 12}${h < 12 ? "am" : "pm"}`;

function Value({ value }: { value: string }) {
  const urls = urlsIn(value);
  if (!urls.length) return <>{value || "—"}</>;
  const rest = value.replace(/https?:\/\/[^\s,]+/gi, "").replace(/[\s,]+/g, " ").trim();
  return (
    <>
      {rest && <span>{rest} </span>}
      {urls.map((u, i) => (
        <a key={u + i} href={u} target="_blank" rel="noreferrer" className={styles.link} style={{ marginRight: 8 }}>
          {urls.length > 1 ? `Open ${i + 1}` : "Open"} ↗
        </a>
      ))}
    </>
  );
}

/** Order of the role groups in the "Active people" list. */
const PEOPLE_ROLES: Role[] = ["im", "ic", "ifo", "fo", "qc", "rig", "hardware", "internal", "admin"];

function Facts({ fields }: { fields: HubField[] }) {
  return (
    <dl className={s.facts}>
      {fields.map((f) => (
        <div key={f.heading} style={{ display: "contents" }}>
          {/* Two or more spaces (or a line break) in a sheet heading start a new line, e.g. "Airbnb  Exact Location". */}
          <dt>
            {f.heading.split(/\s*\n\s*| {2,}/).map((part, i) => (
              <span key={i} style={{ display: "block" }}>
                {part}
              </span>
            ))}
          </dt>
          <dd>
            <Value value={f.value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Missing({ hint }: { hint: string }) {
  return <p className={s.empty}>Not in the hub sheet yet. Add a column such as {hint}.</p>;
}

function Card({ title, wide, id, children }: { title: string; wide?: boolean; id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className={`${styles.card} ${wide ? s.wide : ""}`} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function facility(value: string): "yes" | "no" | "unknown" {
  const v = value.trim().toLowerCase();
  if (/^(y|yes|available|ok|true|✓|✔|present|working|1)\b/.test(v)) return "yes";
  if (/^(n|no|not|na|n\/a|false|✗|✘|missing|0)\b/.test(v)) return "no";
  return v ? "yes" : "unknown";
}

/** The facilities every hub is checked for, each with a small icon. Sheet columns are matched by name. */
const FACILITY_LIST: { name: string; icon: string; match: RegExp }[] = [
  { name: "Tea / Juice", icon: "☕", match: /tea|juice|coffee/ },
  { name: "2 Wheeler", icon: "🛵", match: /wheeler|bike|scooter/ },
  { name: "Drinking Water", icon: "💧", match: /water/ },
  { name: "First Aid Kit", icon: "🩹", match: /first aid|medical/ },
  { name: "Fire Extinguisher", icon: "🧯", match: /fire/ },
  { name: "Wi-fi", icon: "📶", match: /wi-?fi|internet/ },
  { name: "CCTV", icon: "📹", match: /cctv|camera/ },
  { name: "AC", icon: "❄️", match: /\bac\b|air ?con/ },
  { name: "Power backup", icon: "🔋", match: /power backup|generator|inverter|ups\b/ },
];

function facilityRows(fields: HubField[]) {
  const used = new Set<string>();
  const rows = FACILITY_LIST.map((f) => {
    const hit = fields.find((x) => !used.has(x.heading) && f.match.test(x.heading.toLowerCase()));
    if (hit) used.add(hit.heading);
    return { name: f.name, icon: f.icon, value: hit?.value ?? "", inSheet: !!hit };
  }).filter((f) => f.inSheet || !["AC", "Power backup"].includes(f.name));
  for (const x of fields) if (!used.has(x.heading)) rows.push({ name: x.heading, icon: "•", value: x.value, inSheet: true });
  return rows;
}

export default async function HubOverviewPage({ searchParams }: PageProps<"/dashboard/hub-overview">) {
  const user = await requireRole();
  const sp = await searchParams;
  const store = getStore();
  const [hubs, people, items, sheet, hubPhotos] = await Promise.all([
    store.list("hubs"),
    store.list("people"),
    store.list("items"),
    readHubSheet(),
    store.list("hub_photos"),
  ]);

  const cityOfHub = (h: { city?: string; name: string }) => (h.city ?? "").trim() || h.name;
  const activeHubs = hubs.filter((h) => h.active !== "false");
  const cities = [...new Set(activeHubs.map(cityOfHub))].sort((a, b) => a.localeCompare(b));
  const picked = one(sp.city);
  const rights = uploadCities(user, hubs, people);
  const ownCity = cities.find((c) => rights.cities.has(c.toLowerCase()));
  const city = cities.find((c) => c.toLowerCase() === picked.toLowerCase()) ?? ownCity ?? cities[0] ?? "";
  const canEdit = canUploadTo(rights, city);
  const roomPhotos = HUB_ROOMS.map((room) => ({
    room,
    // Oldest first, so "Kitchen 1" stays the same photo when more are added.
    photos: hubPhotos
      .filter((p) => p.city.toLowerCase() === city.toLowerCase() && p.room === room)
      .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at) || a.photo_id.localeCompare(b.photo_id)),
  })).filter((r) => r.photos.length);
  const flash = one(sp.error) ? { bad: true, text: one(sp.error) } : one(sp.added) ? { bad: false, text: `Added ${one(sp.added)} photo(s).` } : one(sp.removed) ? { bad: false, text: "Photo removed." } : undefined;

  const hubIds = hubs.filter((h) => cityOfHub(h).toLowerCase() === city.toLowerCase()).map((h) => h.hub_id);
  const inCity = new Set(hubIds);
  const row = rowForCity(sheet.rows, city);
  const section = (name: HubSection) => (row?.fields ?? []).filter((f) => f.section === name && f.value);

  // --- From the app's data ---------------------------------------------------------------------------
  const cityPeople = people.filter((p) => inCity.has(p.hub) && p.active !== "false");
  const fos = cityPeople.filter((p) => p.role === "fo").length;
  const ifos = cityPeople.filter((p) => p.role === "ifo").length;
  const byName = (a: string, b: string) => a.localeCompare(b);
  const ims = cityPeople.filter((p) => p.role === "im").map((p) => p.name).sort(byName);
  // Every active person at this city's hubs, by role (names only).
  const activeByRole = PEOPLE_ROLES.map((role) => ({
    role,
    names: cityPeople.filter((p) => p.role === role).map((p) => p.name).sort(byName),
  })).filter((g) => g.names.length > 0);
  const ics = cityPeople.filter((p) => p.role === "ic").map((p) => p.name);

  const cityItems = items.filter((i) => inCity.has(i.current_hub));
  const byType = new Map<string, { total: number; stock: number; out: number; other: number }>();
  const byStatus = new Map<string, number>();
  for (const i of cityItems) {
    const t = i.item_type || "sd_card";
    const r = byType.get(t) ?? { total: 0, stock: 0, out: 0, other: 0 };
    r.total++;
    if (i.status === "in_stock") r.stock++;
    else if (OUT_STATUSES.has(i.status)) r.out++;
    else r.other++;
    byType.set(t, r);
    byStatus.set(i.status, (byStatus.get(i.status) ?? 0) + 1);
  }

  const since = insightStart();
  const [byAction, byHour] = hubIds.length
    ? await Promise.all([
        store.countEvents({ anyHubs: hubIds, since, actions: ["check_out", "check_in", "receive"] }, ["action"]),
        store.countEvents({ anyHubs: hubIds, since, actions: ["check_out", "check_in", "receive"] }, ["hour"]),
      ])
    : [[], []];
  const outs = byAction.filter((r) => r.action === "check_out").reduce((a, r) => a + r.n, 0);
  const ins = byAction.filter((r) => r.action !== "check_out").reduce((a, r) => a + r.n, 0);
  const hours = Array.from({ length: 24 }, (_, h) => byHour.filter((r) => Number(r.hour) === h).reduce((a, r) => a + r.n, 0));
  const maxHour = Math.max(1, ...hours);
  const peaks = hours
    .map((v, h) => ({ h, v }))
    .filter((x) => x.v > 0)
    .sort((a, b) => b.v - a.v)
    .slice(0, 3);
  const peakSet = new Set(peaks.map((p) => p.h));

  // --- From the sheet ------------------------------------------------------------------------------
  const address = section("address");
  const mapField = section("map")[0];
  // A fixed map pin for a city wins over the sheet (e.g. Bangalore → the Instawork India office).
  const pinned = MAP_PINS[city.trim().toLowerCase()];
  const pos = pinned?.pos ?? (mapField ? parseLatLng(mapField.value) : undefined);
  const addressText = address.map((f) => f.value).join(", ");
  const mapQuery = pinned ? pinned.query : pos ? `${pos[0]},${pos[1]}` : addressText;
  const mapLink = pinned?.link ?? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery)}`;
  const rent = section("rent");
  const photos = section("photos");
  const audits = section("audits");
  const facilities = (row?.fields ?? []).filter((f) => f.section === "facilities");

  return (
    <div className={styles.root}>
      <main className={styles.wrap}>
        <p className={styles.back}>
          <Link href="/dashboard">← Dashboard</Link>
        </p>
        <h1>Hub overview</h1>
        <p className={styles.muted}>
          {canEdit ? "You can add and remove photos for this city. " : "View only. "}
          Hub details come from the hub Google Sheet (refreshed every 5 minutes); stock, people and
          check-in/out numbers come from this app.
        </p>

        <nav className={styles.tabs} aria-label="City" style={{ marginTop: 12 }}>
          {cities.map((c) =>
            c === city ? (
              <span key={c} className={`${styles.tab} ${styles.tabOn}`} aria-current="page">
                {c}
              </span>
            ) : (
              <Link key={c} href={`/dashboard/hub-overview?${new URLSearchParams({ city: c })}`} className={styles.tab}>
                {c}
              </Link>
            ),
          )}
        </nav>

        {sheet.error && (
          <p className={styles.muted} role="alert" style={{ color: "var(--critical)", marginTop: 10 }}>
            Couldn&apos;t read the hub sheet just now ({sheet.error}). App numbers below are still live.
          </p>
        )}
        {!sheet.error && !row && (
          <p className={styles.muted} style={{ marginTop: 10 }}>
            {city} has no row in the hub sheet yet, so only the app&apos;s numbers show.
          </p>
        )}

        <div className={s.grid}>
          <Card title="Address & location">
            {address.length ? (
              <Facts fields={address} />
            ) : pinned?.address ? (
              <Facts fields={[{ heading: "Address", value: pinned.address, section: "address" }]} />
            ) : (
              <Missing hint={'"Address"'} />
            )}
            {mapQuery ? (
              <>
                <iframe
                  className={s.map}
                  title={`Map of the ${city} hub`}
                  loading="lazy"
                  referrerPolicy="no-referrer-when-downgrade"
                  src={`https://maps.google.com/maps?q=${encodeURIComponent(mapQuery)}&z=15&output=embed`}
                />
                <p style={{ marginTop: 6 }}>
                  <a
                    className={styles.link}
                    href={mapLink}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open in Google Maps ↗
                  </a>
                  {!pos && <span className={s.empty}> (no map pin in the sheet; found by address)</span>}
                </p>
              </>
            ) : null}
          </Card>

          <Card title="Owner & rent">
            {rent.length ? (
              rent.map((f) => {
                const num = Number(f.value.replace(/[₹,\s]/g, ""));
                return (
                  <div key={f.heading} style={{ marginBottom: 8 }}>
                    <div className={s.rent}>{Number.isFinite(num) && f.value ? `₹${num.toLocaleString("en-IN")}` : f.value}</div>
                    <div className={styles.muted}>{f.heading}</div>
                  </div>
                );
              })
            ) : (
              <Missing hint={'"Rental cost per day"'} />
            )}
            <h3 style={{ margin: "12px 0 6px", fontSize: "0.95rem" }}>Owner</h3>
            {section("owner").length ? <Facts fields={section("owner")} /> : <Missing hint={'"Owner name", "Owner phone"'} />}
          </Card>

          <Card title={`IM at this hub (${ims.length})`}>
            {ims.length ? (
              <ul className={s.names}>
                {ims.map((name, i) => (
                  <li key={name + i}>{name}</li>
                ))}
              </ul>
            ) : (
              <p className={s.empty}>No active IM in the app for {city}.</p>
            )}
            {section("im").length > 0 && (
              <div style={{ marginTop: 10 }}>
                <Facts fields={section("im")} />
              </div>
            )}
          </Card>

          <Card title="People">
            <div className={styles.tiles}>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>Active FOs</span>
                <span className={styles.tileValue}>{n(fos)}</span>
              </div>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>Active IFOs</span>
                <span className={styles.tileValue}>{n(ifos)}</span>
              </div>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>IMs</span>
                <span className={styles.tileValue}>{n(ims.length)}</span>
              </div>
            </div>
            <h3 style={{ margin: "12px 0 6px", fontSize: "0.95rem" }}>City team</h3>
            {section("team").length || ics.length ? (
              <>
                {section("team").length > 0 && <Facts fields={section("team")} />}
                {ics.length > 0 && !section("team").some((f) => /\bic\b/i.test(f.heading)) && (
                  <Facts fields={[{ heading: "IC (from app)", value: ics.join(", "), section: "team" }]} />
                )}
              </>
            ) : (
              <Missing hint={'"Data Captain", "Live QA", "Field QA", "IC Name"'} />
            )}
            <h3 style={{ margin: "14px 0 6px", fontSize: "0.95rem" }}>Active people ({n(cityPeople.length)})</h3>
            {activeByRole.length ? (
              activeByRole.map((g) => (
                <details key={g.role} className={styles.details} style={{ marginTop: 6 }}>
                  <summary>
                    {ROLE_LABELS[g.role]} ({n(g.names.length)})
                  </summary>
                  <ul className={s.names}>
                    {g.names.map((name, i) => (
                      <li key={name + i}>{name}</li>
                    ))}
                  </ul>
                </details>
              ))
            ) : (
              <p className={s.empty}>No active people in the app for {city}.</p>
            )}
          </Card>

          <Card title="Capacity">
            {section("capacity").length ? (
              <Facts fields={section("capacity")} />
            ) : (
              <Missing hint={'"Max rigs", "Night shift ready"'} />
            )}
          </Card>

          <Card title="City inventory">
            {cityItems.length ? (
              <>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Type</th>
                      <th className={styles.num}>Total</th>
                      <th className={styles.num}>In stock</th>
                      <th className={styles.num}>Out</th>
                      <th className={styles.num}>Other</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...byType].sort((a, b) => b[1].total - a[1].total).map(([t, r]) => (
                      <tr key={t}>
                        <td>{ITEM_TYPE_LABELS[t] ?? t}</td>
                        <td className={styles.num}>{n(r.total)}</td>
                        <td className={styles.num}>{n(r.stock)}</td>
                        <td className={styles.num}>{n(r.out)}</td>
                        <td className={styles.num}>{n(r.other)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className={styles.muted} style={{ marginTop: 8 }}>
                  {[...byStatus]
                    .sort((a, b) => b[1] - a[1])
                    .map(([st, c]) => `${STATUS_LABELS[st as Status] ?? st}: ${n(c)}`)
                    .join(" · ")}
                </p>
                {hubIds[0] && (
                  <p style={{ marginTop: 6 }}>
                    <Link className={styles.link} href={`/dashboard/hub/${encodeURIComponent(hubIds[0])}`}>
                      Full hub stats →
                    </Link>
                  </p>
                )}
              </>
            ) : (
              <p className={s.empty}>No items at {city} hubs.</p>
            )}
          </Card>

          <Card title={`Hub insights (last ${INSIGHT_DAYS} days)`} wide>
            <div className={styles.tiles}>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>Check-outs</span>
                <span className={styles.tileValue}>{n(outs)}</span>
              </div>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>Check-ins / receives</span>
                <span className={styles.tileValue}>{n(ins)}</span>
              </div>
              <div className={styles.tile}>
                <span className={styles.tileLabel}>Busiest hours</span>
                <span className={styles.tileValue} style={{ fontSize: "1.1rem" }}>
                  {peaks.length ? peaks.map((p) => `${hourLabel(p.h)}–${hourLabel((p.h + 1) % 24)}`).join(", ") : "—"}
                </span>
              </div>
            </div>
            <div className={s.hours} aria-label="Check-ins and check-outs by hour of day">
              {hours.map((v, h) => (
                <div
                  key={h}
                  className={`${s.bar} ${peakSet.has(h) ? s.barPeak : ""}`}
                  style={{ height: `${(v / maxHour) * 100}%` }}
                  title={`${hourLabel(h)}: ${n(v)} items`}
                />
              ))}
            </div>
            <div className={s.hourLabels}>
              {hours.map((_, h) => (
                <span key={h}>{h % 3 === 0 ? hourLabel(h) : ""}</span>
              ))}
            </div>
            <p className={styles.muted} style={{ marginTop: 6 }}>
              Items checked in or out per hour of day (IST). Orange = busiest hours.
            </p>
          </Card>

          <Card title="Facilities">
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
              {facilityRows(facilities).map((f) => {
                const st = f.inSheet ? facility(f.value) : "unknown";
                return (
                  <li key={f.name} style={{ display: "flex", alignItems: "center", gap: 8 }} title={f.value || "Not filled in"}>
                    <span aria-hidden="true" style={{ width: 22, textAlign: "center" }}>{f.icon}</span>
                    <span style={{ flex: 1 }}>{f.name}</span>
                    <span className={s[st]}>{st === "yes" ? "✓ Yes" : st === "no" ? "✗ No" : "Not filled in"}</span>
                  </li>
                );
              })}
            </ul>
            {facilities.length === 0 && (
              <p className={s.empty} style={{ marginTop: 8 }}>Add these as Yes / No columns in the hub sheet to fill them in.</p>
            )}
          </Card>

          <Card title="Photos" wide id="photos">
            {flash && (
              <p role={flash.bad ? "alert" : "status"} style={{ color: flash.bad ? "var(--critical)" : "var(--good)", margin: "0 0 10px" }}>
                {flash.text}
              </p>
            )}
            {roomPhotos.length ? (
              roomPhotos.map((r) => (
                <div key={r.room} style={{ marginBottom: 14 }}>
                  <h3 style={{ margin: "0 0 6px", fontSize: "0.95rem" }}>
                    {r.room} <span className={styles.muted}>({r.photos.length})</span>
                  </h3>
                  <div className={s.gallery}>
                    {r.photos.map((p, i) => (
                      <figure key={p.photo_id} className={s.shot}>
                        <a
                          href={`/api/hub-photo/${encodeURIComponent(p.photo_id)}`}
                          target="_blank"
                          rel="noreferrer"
                          title={`Added by ${p.recorded_by_name || p.recorded_by}`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={`/api/hub-photo/${encodeURIComponent(p.photo_id)}`} alt={`${r.room}, ${city} hub`} loading="lazy" />
                        </a>
                        <figcaption className={styles.muted}>
                          {/* Photo name = room + number (user 2026-12-21); the uploader shows on hover. */}
                          <b style={{ display: "block", color: "var(--text-primary, #0b0b0b)" }}>
                            {r.room} {i + 1}
                          </b>
                          {formatDay(p.recorded_at)}
                          {canEdit && (
                            <form action={deleteHubPhoto} style={{ display: "inline" }}>
                              <input type="hidden" name="id" value={p.photo_id} />
                              <input type="hidden" name="city" value={city} />
                              <button type="submit" className={s.remove} aria-label="Remove this photo">
                                Remove
                              </button>
                            </form>
                          )}
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                </div>
              ))
            ) : (
              <p className={s.empty}>No photos uploaded for {city} yet.{canEdit ? "" : " The city's IM can add them."}</p>
            )}
            {photos.length > 0 && (
              <>
                <h3 style={{ margin: "12px 0 6px", fontSize: "0.95rem" }}>From the hub sheet</h3>
                <div className={s.photos}>
                  {photos.map((f) => {
                    const url = urlsIn(f.value)[0];
                    return url ? (
                      <a key={f.heading} href={url} target="_blank" rel="noreferrer" className={s.photo}>
                        <strong>{f.heading}</strong>
                        <span className={styles.link}>View photos ↗</span>
                      </a>
                    ) : (
                      <div key={f.heading} className={s.photo}>
                        <strong>{f.heading}</strong>
                        <span className={styles.muted}>{f.value}</span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
            {canEdit && <PhotoUpload city={city} rooms={HUB_ROOMS} />}
          </Card>

          <Card title="Hub audits">
            {audits.length ? <Facts fields={audits} /> : <Missing hint={'"Audit Slack message", "Audit video", "Audited by", "Audit date"'} />}
            <p style={{ marginTop: 12 }}>
              <a className={s.button} href={CCTV_AUDIT_URL} target="_blank" rel="noreferrer">
                Open CCTV audit ↗
              </a>
            </p>
          </Card>

          {section("other").length > 0 && (
            <Card title="Other details">
              <Facts fields={section("other")} />
            </Card>
          )}
        </div>
      </main>
    </div>
  );
}
