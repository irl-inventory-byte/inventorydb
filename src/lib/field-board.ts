/**
 * The FO / IFO field leaderboard rules (rig-metrics fieldLeaderboard), as a step-by-step replay of one rig's
 * history. Shared by the in-memory leaderboard and the database's per-rig running summaries
 * (store/rig-board.ts), so both count exactly the same way.
 *
 * A rig's history is its field check-outs, IM check-ins and QC results, in time order (ties: events before
 * QC results, then insertion order). Each check-out to an FO / IFO counts for them; a check-in by the same
 * person counts as returned and waits for the next QC Pass / Fail; going out again (or an internal check-out)
 * before any result leaves that check-in without one.
 */

export type FieldStepKind = "out" | "in" | "pass" | "fail" | "reset";

export interface FieldStep {
  kind: FieldStepKind;
  /** out: who it went to; in: who returned it; otherwise "" */
  person: string;
}

/** Where one rig's replay stands. */
export interface FieldReplay {
  /** FO / IFO holding the rig now */
  outWith: string;
  /** FO / IFO whose check-in is waiting for a QC result */
  waiting: string;
}

export interface FieldCounts {
  checkouts: number;
  returned: number;
  qcPass: number;
  qcFail: number;
  awaitingQc: number;
}

export const emptyCounts = (): FieldCounts => ({ checkouts: 0, returned: 0, qcPass: 0, qcFail: 0, awaitingQc: 0 });

const FIELD_STATUS = new Set(["with_fo", "traveling"]); // IM → FO, IM → IFO

/** The leaderboard step an event is, or null when it does not take part. */
export function fieldStepOf(e: { action: string; status_after: string; to_id: string; from_id: string }): FieldStep | null {
  if (e.action === "check_out" && FIELD_STATUS.has(e.status_after)) return { kind: "out", person: e.to_id };
  if (e.action === "check_out" && e.status_after === "with_internal") return { kind: "reset", person: "" };
  if (e.action === "receive" && e.status_after === "in_stock") return { kind: "in", person: e.from_id };
  return null;
}

/** The leaderboard step a QC result is, or null (Repaired / QC pending are not results). */
export function qcStepOf(status: string): FieldStep | null {
  return status === "pass" || status === "fail" ? { kind: status, person: "" } : null;
}

/** Apply one step to a rig's replay, adding to the counts of the people involved (`get` gives a person's). */
export function fieldStep(state: FieldReplay, s: FieldStep, get: (person: string) => FieldCounts): void {
  if (s.kind === "out") {
    if (state.waiting) get(state.waiting).awaitingQc--; // went out again with no QC result: that check-in has none
    state.waiting = "";
    state.outWith = s.person;
    if (s.person) get(s.person).checkouts++;
  } else if (s.kind === "reset") {
    if (state.waiting) get(state.waiting).awaitingQc--;
    state.waiting = "";
    state.outWith = "";
  } else if (s.kind === "in") {
    // Count it for the FO / IFO the rig was checked out to (an IM → IM move is not a field check-in).
    if (state.outWith && s.person === state.outWith) {
      const p = get(state.outWith);
      p.returned++;
      p.awaitingQc++;
      state.waiting = state.outWith;
    }
    state.outWith = "";
  } else if (state.waiting) {
    const p = get(state.waiting);
    p.awaitingQc--;
    if (s.kind === "pass") p.qcPass++;
    else p.qcFail++;
    state.waiting = "";
  }
}
