import { filterBookings, foAttendance, isLateFo, LATE_FO_GRACE_MIN } from "@/lib/qc-tracker";
import type { QcBooking } from "@/lib/schema";

const t = Date.parse;
const IST_HM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
export const FO_STATUS = [
  ["", "All"], ["attended", "FOs who reported"], ["absent", "FOs who never reported"], ["reported", "Reported visits"],
  ["repeat", "FOs with multiple visits"], ["punctual", "On time or early"],
  ["grace", `Late by up to ${LATE_FO_GRACE_MIN} min`], ["late", `Late by over ${LATE_FO_GRACE_MIN} min`],
  ["ontime", "On time incl. grace"], ["reason_missing", "Reason missing"],
  ["reason_done", "Reason filled"], ["not", "Not reported"], ["exit", "FO clear out"],
] as const;

type Filters = {
  from: string; to: string; hub: string; q: string; ops: string;
  tfrom: string; tto: string; status: string;
};

/** Both the report and Excel apply status after resolving FO identities across visits. */
export function foReport(rows: QcBooking[], filters: Filters, now: number) {
  const { from, to, hub, q, ops, tfrom: tFrom, tto: tTo, status } = filters;
  // Compare exact timestamps, not rounded minutes. The grace group is not a late violation.
  const result = (b: QcBooking) => {
    if (!b.reported_at) return t(b.report_at) > now ? "due" : "not";
    if (isLateFo(b)) return "late";
    return t(b.reported_at) > t(b.report_at) ? "grace" : "punctual";
  };
  // FOs whose reporting time hasn't come yet are left out.
  const inRange = filterBookings(rows, { from, to, hub, q })
    .filter((b) => !b.cancel_at && result(b) !== "due")
    .filter((b) => !ops || b.created_by_name === ops)
    .filter((b) => {
      const hm = IST_HM.format(new Date(t(b.report_at)));
      return (!tFrom || hm >= tFrom) && (!tTo || hm <= tTo);
    });
  const count = (k: string) => inRange.filter((b) => result(b) === k).length;
  const punctual = count("punctual");
  const grace = count("grace");
  const late = count("late");
  const missed = count("not");
  const reported = punctual + grace + late;
  const attendance = foAttendance(inRange);
  // Late or not reported: these need a reason from Ops.
  const needsReason = (b: QcBooking) => result(b) === "late" || result(b) === "not";
  const noReason = inRange.filter((b) => needsReason(b) && !b.late_comment).length;
  const match = (b: QcBooking) =>
    !status ? true
    : status === "reported" || status === "attended" ? !!b.reported_at
    : status === "absent" ? attendance.neverReported(b)
    : status === "repeat" ? attendance.hasMultipleVisits(b)
    : status === "ontime" ? result(b) === "punctual" || result(b) === "grace"
    : status === "exit" ? !!b.exit_at
    : status === "reason_missing" ? needsReason(b) && !b.late_comment
    : status === "reason_done" ? needsReason(b) && !!b.late_comment
    : result(b) === status;
  const shown = inRange.filter(match).sort((a, b) => t(b.report_at) - t(a.report_at));
  const shownFos = status ? attendance.count(shown) : attendance.total;
  return { inRange, attendance, punctual, grace, late, missed, reported, noReason,
    shown, shownFos, result, needsReason };
}
