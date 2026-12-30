import { returnChecks, stillIssued } from "../qc-return";
import { TABS, type Row, type TabName } from "../schema";
import type { TableBackend } from "./backend";

// In-memory backend for development and tests. Data is lost on restart.
export class MemoryBackend implements TableBackend {
  private tabs = new Map<TabName, Row[]>();

  async ensureTabs() {
    for (const tab of Object.keys(TABS) as TabName[]) {
      if (!this.tabs.has(tab)) this.tabs.set(tab, []);
    }
  }

  async readAll(tab: TabName) {
    return (this.tabs.get(tab) ?? []).map((r) => ({ ...r }));
  }

  async commitQcIssue(events: Row[], items: Row[], issue: Row) {
    // Stage all three lists synchronously so no other writer can interleave.
    const tickets = [...(this.tabs.get("qc_tracker") ?? [])];
    const at = tickets.findIndex(t => t.booking_id === issue.booking_id);
    const current = tickets[at];
    const inventory = new Map(this.tabs.get("items")?.map(r => [r.item_id, r]));
    const {previousFoId, previousOwner, previousUpdate, returnBatch, returnIssuedAt, returnRigs, returnLog, returnBatches,
      swapBatch, swapRigs, swapLog, swapOwner, ...saved} = issue;
    if (!current || current.cancel_at || current.exit_at || current.leave_at) throw new Error("QC ticket no longer available.");
    if (returnBatch) {
      if (current.issue_batch !== returnBatch || current.issued_at !== returnIssuedAt || current.rig_ids !== returnRigs ||
          (current.release_log || "") !== returnLog ||
          current.fo_id !== issue.fo_id || current.hub !== issue.hub || current.rigs !== issue.rigs)
        throw new Error("Checkout changed before QC return.");
      const history = this.tabs.get("events") ?? [];
      for (const item of items) {
        const last = history.findLast(e => e.item_id === item.item_id);
        if (!stillIssued(inventory.get(item.item_id),last,current.fo_id,JSON.parse(returnBatches)[item.item_id])) throw new Error("Rig custody changed.");
      }
    } else if (swapBatch) {
      if (current.issue_batch !== swapBatch || current.rig_ids !== swapRigs || current.release_log !== swapLog ||
          current.fo_id !== issue.fo_id || (current.handover_owner || "") !== swapOwner)
        throw new Error("Replacement reservation changed.");
    } else if (current.issued_at || current.issue_batch || (previousFoId !== undefined &&
        (current.fo_id !== previousFoId || (current.handover_owner || '') !== previousOwner || (current.updated_at || '') !== previousUpdate))) {
      throw new Error('QC ticket changed. Reopen it before sending.');
    }
    tickets[at] = saved;
    for (const item of items) inventory.set(item.item_id, { ...item });
    const history = [...(this.tabs.get("events") ?? []), ...events.map(e => ({ ...e }))];
    if (returnBatch) this.tabs.set("qc_checks", [...(this.tabs.get("qc_checks") ?? []), ...returnChecks(events)]);
    this.tabs.set("events", history);
    this.tabs.set("items", [...inventory.values()]);
    this.tabs.set("qc_tracker", tickets);
  }

  async append(tab: TabName, rows: Row[]) {
    const list = this.tabs.get(tab) ?? [];
    list.push(...rows.map((r) => ({ ...r })));
    this.tabs.set(tab, list);
  }

  async upsert(tab: TabName, rows: Row[]) {
    const key = TABS[tab][0];
    const list = this.tabs.get(tab) ?? [];
    const index = new Map(list.map((r, i) => [r[key], i]));
    for (const row of rows) {
      const at = index.get(row[key]);
      if (at === undefined) {
        index.set(row[key], list.length);
        list.push({ ...row });
      } else {
        list[at] = { ...row };
      }
    }
    this.tabs.set(tab, list);
  }
}
