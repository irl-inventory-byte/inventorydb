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
    if (at < 0 || tickets[at].issued_at || tickets[at].issue_batch || tickets[at].cancel_at) {
      throw new Error("QC ticket no longer available.");
    }
    tickets[at] = { ...issue };
    const inventory = new Map(this.tabs.get("items")?.map(r => [r.item_id, r]));
    for (const item of items) inventory.set(item.item_id, { ...item });
    const history = [...(this.tabs.get("events") ?? []), ...events.map(e => ({ ...e }))];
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
