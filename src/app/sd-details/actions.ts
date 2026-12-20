"use server";

import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { displayName } from "@/lib/actors";
import { requireRole } from "@/lib/authz";
import { getStore } from "@/lib/store";
import type { SdCardDuration } from "@/lib/schema";
import { istTimestamp } from "@/lib/time";
import { syncProductivitySerialsToRigSheet } from "@/lib/rig-data-sheet";

type Team = "im" | "rig";

// The two Google Apps Script forms this data used to be entered into directly. Submissions are now
// saved to our own database first (the record this app actually reads back), and a copy is also
// POSTed here as a best effort — these endpoints are behind the organization's Google sign-in, so
// this could not be inspected directly; the field names below are a best guess from the form's
// visible labels. If the copy stops landing in the Google Sheet, the field names are the first thing
// to check (`forwarded` on the saved row records what happened: "pending" until the copy is tried
// just after the save, then "yes" or "no: <reason>").
const FORWARD_URL: Record<Team, string> = {
  im: "https://script.google.com/a/macros/ailabs.instawork.com/s/AKfycbxv4qQ0v9OAM-Oo5e-cftWhK1mAKOFXPbaVY9hCQGDHL9JSBT55KKjE5F-Vjp3EGzKxGg/exec",
  rig: "https://script.google.com/a/macros/ailabs.instawork.com/s/AKfycbzHG48Yr4YgQrhnH-EhR0JFpLCw0Rh5bqUgoyG0AdOejbqDC8lOQ-VodXYPIgHzZD8J/exec",
};

async function forwardToScript(team: Team, fields: Record<string, string>): Promise<string> {
  try {
    const res = await fetch(FORWARD_URL[team], {
      method: "POST",
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(6000),
    });
    return res.ok ? "yes" : `no: HTTP ${res.status}`;
  } catch (err) {
    return `no: ${err instanceof Error ? err.message : "failed"}`;
  }
}

/** Shared by both the IM and Rig team SD card details forms; `team` (a hidden field) tells them apart. */
export async function saveSdDetails(formData: FormData) {
  const user = await requireRole("admin", "im", "rig");

  const team: Team = String(formData.get("team") ?? "") === "rig" ? "rig" : "im";
  if (team === "im" && user.role !== "admin" && user.role !== "im") redirect("/?denied=1");
  if (team === "rig" && user.role !== "admin" && user.role !== "rig") redirect("/?denied=1");

  const back = (q: Record<string, string>) => redirect(`/sd-details/${team}?${new URLSearchParams(q)}`);

  const cardDate = String(formData.get("card_date") ?? "").trim();
  const teamMember = String(formData.get("team_member") ?? "").trim();
  const foIfo = String(formData.get("fo_ifo") ?? "").trim();
  const icName = String(formData.get("ic_name") ?? "").trim();
  const icNumber = String(formData.get("ic_number") ?? "").trim();
  const city = String(formData.get("city") ?? "").trim();
  const serial = String(formData.get("serial") ?? "").trim();
  const duration = String(formData.get("duration") ?? "").trim();
  const failedHours = String(formData.get("failed_hours") ?? "").trim();
  const failedRawClips = String(formData.get("failed_raw_clips") ?? "").trim();
  const rawClips = String(formData.get("raw_clips") ?? "").trim();
  // IM form only: "detected" | "not_detected". Rig form only: free-text note. Each is blank on the
  // other form's entries — see sd-details/SdDetailsForm.tsx.
  const detected = team === "im" ? String(formData.get("detected") ?? "").trim() : "";
  const note = team === "rig" ? String(formData.get("note") ?? "").trim() : "";
  // Rig form only: not asked on the form anymore (removed per request) — every Rig-form entry is just
  // recorded as "rig" (shown as "Productivity team" everywhere it's displayed). Still "" for IM
  // entries. See sd-details/SdDetailsForm.tsx.
  const subTeam = team === "rig" ? "rig" : "";

  if (!cardDate || !teamMember || !foIfo || !icName || !city || !serial || !duration || !rawClips) {
    back({ error: "Fill in all the required fields." });
  }
  if (!icNumber.startsWith("IC-")) back({ error: "IC-Number must start with IC-." });
  if (!/^\d{1,2}:\d{2}:\d{2}$/.test(duration)) back({ error: "Duration must be in HH:MM:SS format, e.g. 01:30:45." });
  if (failedHours && !/^\d{1,2}:\d{2}:\d{2}$/.test(failedHours)) back({ error: "Failed hours must be in HH:MM:SS format, e.g. 00:15:00." });
  if (failedRawClips && !/^\d+$/.test(failedRawClips)) back({ error: "Failed clips must be a whole number." });

  const people = await getStore().list("people");
  const recordedByName = displayName(people, user.personId ?? "") || user.name || user.email || "";

  const recordId = `sdd-${randomUUID().slice(0, 8)}`;
  const rowToSave = {
    record_id: recordId,
    team,
    sub_team: subTeam,
    card_date: cardDate,
    team_member: teamMember,
    fo_ifo: foIfo,
    ic_name: icName,
    ic_number: icNumber,
    city,
    serial,
    duration,
    failed_hours: failedHours,
    failed_raw_clips: failedRawClips,
    raw_clips: rawClips,
    detected,
    note,
    recorded_by: user.email ?? "unknown",
    recorded_by_name: recordedByName,
    recorded_at: istTimestamp(),
    // Until the copy below has been tried; then "yes" or "no: <reason>".
    forwarded: "pending",
  };
  await getStore().appendRows("sd_card_durations", [rowToSave]);

  // The record is saved; the copy to the old Google form is best effort, so it runs after the page has
  // redirected and the user never waits for it (up to 6 s when the form is slow or unreachable).
  after(() => forwardCopy(team, rowToSave));

  back({ saved: "1" });
}

async function forwardCopy(team: Team, rowToSave: SdCardDuration) {
  const r = rowToSave;
  const forwarded = await forwardToScript(team, {
    "SD CARD DATE": r.card_date,
    [team === "im" ? "IM" : "RIG TEAM NAME"]: r.team_member,
    ...(team === "rig" && { TEAM: "Rig team" }),
    "FO / IFO": r.fo_ifo,
    "IC NAME": r.ic_name,
    CITY: r.city,
    "IC-NUMBER": r.ic_number,
    "SD CARD SERIAL NUMBER / ASSET TAG": r.serial,
    DU_TIME: r.duration,
    FAILED_HOURS: r.failed_hours,
    FAILED_RAW_CLIPS: r.failed_raw_clips,
    "NO. OF RAW CLIPS": r.raw_clips,
  });
  if (forwarded !== "yes") console.warn(`[sd-details] copy of ${r.record_id} to the ${team} Google form failed: ${forwarded}`);
  // Send the WHOLE row back, not just {record_id, forwarded} — upsert() always writes every column of
  // the table, so a partial object here would blank out every other field on this row (that was the
  // original bug: the row looked right for a moment, then went blank once this ran).
  try {
    await getStore().upsert("sd_card_durations", [{ ...rowToSave, forwarded }]);
  } catch (err) {
    console.error(`[sd-details] could not record the copy status of ${r.record_id}:`, err);
  }
}

/**
 * Called from the Productivity team (Rig) SD card details form once both the serial and the SD card
 * date are filled in: looks ONLY at IM SD card details entries (team === "im") for an exact match on
 * both serial and card_date, and returns the fields that are safe to copy forward — FO/IFO, IC name,
 * IC-Number, city, duration and raw clips — so the Rig form can pre-fill them. No other matching is
 * done (not by serial alone, not across a date range, not from other Rig entries): if there's no IM
 * entry for that exact serial + date, this returns null and the form leaves everything as typed. The
 * IM form itself no longer auto-fills anything (see SdDetailsForm.tsx).
 */
export async function lookupImEntryForRig(serial: string, cardDate: string): Promise<{
  fo_ifo: string;
  ic_name: string;
  ic_number: string;
  city: string;
  duration: string;
  raw_clips: string;
} | null> {
  await requireRole("admin", "im", "rig");
  const s = serial.trim();
  const d = cardDate.trim();
  if (!s || !d) return null;

  const all = await getStore().list("sd_card_durations");
  const matches = all
    .filter((r) => r.team === "im" && r.serial.trim() === s && r.card_date === d)
    .sort((a, b) => Date.parse(b.recorded_at || "0") - Date.parse(a.recorded_at || "0"));
  const latest = matches[0];
  if (!latest) return null;

  return {
    fo_ifo: latest.fo_ifo || "",
    ic_name: latest.ic_name || "",
    ic_number: latest.ic_number || "",
    city: latest.city || "",
    duration: latest.duration || "",
    raw_clips: latest.raw_clips || "",
  };
}

/**
 * Original lookup, kept only so src/app/sd-details/SdDetailsFields.tsx (an unused, not-wired-up
 * leftover component — nothing imports it) still compiles unchanged: looks up the most recent prior
 * submission for that same serial, across both IM and Rig entries, with no date check. Not used by
 * the real forms (SdDetailsForm.tsx) — those use lookupImEntryForRig above.
 */
export async function lookupSdDetailsBySerial(serial: string): Promise<{
  fo_ifo: string;
  ic_name: string;
  ic_number: string;
  city: string;
  duration: string;
  raw_clips: string;
} | null> {
  await requireRole("admin", "im", "rig");
  const s = serial.trim();
  if (!s) return null;

  const all = await getStore().list("sd_card_durations");
  const matches = all
    .filter((r) => r.serial.trim() === s)
    .sort((a, b) => Date.parse(b.recorded_at || "0") - Date.parse(a.recorded_at || "0"));
  const latest = matches[0];
  if (!latest) return null;

  return {
    fo_ifo: latest.fo_ifo || "",
    ic_name: latest.ic_name || "",
    ic_number: latest.ic_number || "",
    city: latest.city || "",
    duration: latest.duration || "",
    raw_clips: latest.raw_clips || "",
  };
}

/**
 * Matches every row of the "Rig Data" Google Sheet to a Productivity-team SD card serial, by Date +
 * City + IC, and writes the result straight into that sheet — live from Supabase, no manual
 * download/upload. Triggered from a button on /sd-details (admin only).
 */
export async function syncRigDataSheet(formData: FormData) {
  await requireRole("admin");
  const back = String(formData.get("back") ?? "/sd-details");

  try {
    const result = await syncProductivitySerialsToRigSheet();
    redirect(
      `${back}?${new URLSearchParams({
        syncMatched: String(result.matched),
        syncNotFound: String(result.notFound),
        syncRows: String(result.rows),
        syncColumn: result.column,
      })}`,
    );
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error; // let redirect() through
    const message = error instanceof Error ? error.message : "Could not sync the Rig Data sheet.";
    redirect(`${back}?${new URLSearchParams({ syncError: message })}`);
  }
}