import type { ReceiptPage, TableBackend } from "./backend";
import type { Row } from "../schema";

/**
 * DEMO RIG PRIVACY (user, 2026-12-21): demo rigs (IDs "IC-D…"), their movements, receipts, QC rows, reports and
 * every other per-item detail are read only by Varun's login, mjoshi@ and asaikia@ (and an RSM, who has only the
 * scan page). Everyone else — other admins too — reads the store as if those rigs did not exist. Background jobs
 * (no request: Slack alerts, warm-up) see them hidden too.
 *
 * Applied to every read below the Store, so every page, Excel, PDF and lookup is covered without each one
 * remembering. Movement COUNTS (countEvents, read from running totals) are numbers only and are not split per rig.
 * Writes are not touched.
 */
const isDemo = (id: unknown) => /^\s*IC-D/i.test(String(id ?? ""));
const demoRow = (r: Row) => isDemo(r.item_id);
const demoIds = (ids: unknown) => String(ids ?? "").split(/[\s,]+/).some(isDemo);

export function demoPrivacyGuard<B extends TableBackend>(backend: B): B {
  // Only asked when a read actually returned demo rows, so ordinary reads cost nothing extra.
  const allowed = async () => {
    // Imported lazily: authz → store would otherwise be an import cycle.
    const { canSeeDemoRigsNow } = await import("../authz");
    return canSeeDemoRigsNow();
  };
  const rows = async (list: Row[]) => (list.some(demoRow) && !(await allowed()) ? list.filter((r) => !demoRow(r)) : list);
  const wrapped: Partial<TableBackend> = {
    // Count before filtering, from the same snapshot. Never group restricted rigs by status or holder.
    itemsWithHiddenDemoCount: async () => {
      const all = await backend.readAll("items");
      const visible = await rows(all);
      const hidden = visible === all ? 0 : new Set(all.filter((r) => demoRow(r) && r.item_type === "rig").map((r) => r.item_id)).size;
      return { visible, hidden };
    },
    readAll: async (tab) => rows(await backend.readAll(tab)),
    ...(backend.getEventsByIds && { getEventsByIds: async (ids) => rows(await backend.getEventsByIds!(ids)) }),
    ...(backend.queryEvents && { queryEvents: async (q) => rows(await backend.queryEvents!(q)) }),
    ...(backend.latestPerItem && { latestPerItem: async (f, o) => rows(await backend.latestPerItem!(f, o)) }),
    ...(backend.lostAttachments && { lostAttachments: async (ids) => rows(await backend.lostAttachments!(ids)) }),
    ...(backend.lostAttachmentBody && {
      lostAttachmentBody: async (id, part) => {
        const got = await backend.lostAttachmentBody!(id, part);
        return got && isDemo(got.item_id) && !(await allowed()) ? undefined : got;
      },
    }),
    ...(backend.foUse && {
      foUse: async (f, now) => {
        const list = await backend.foUse!(f, now);
        return list.some((r) => isDemo(r.item_id)) && !(await allowed()) ? list.filter((r) => !isDemo(r.item_id)) : list;
      },
    }),
    ...(backend.fieldBoard && {
      fieldBoard: async (ids) => backend.fieldBoard!(ids.some(isDemo) && !(await allowed()) ? ids.filter((i) => !isDemo(i)) : ids),
    }),
    ...(backend.receipts && {
      receipts: async (q): Promise<ReceiptPage> => {
        const page = await backend.receipts!(q);
        const hidden = (r: { head: Row }) => isDemo(r.head.item_id) || demoIds(r.head.item_ids);
        if (!page.rows.some(hidden) || (await allowed())) return page;
        const kept = page.rows.filter((r) => !hidden(r));
        return { ...page, rows: kept, total: Math.max(0, page.total - (page.rows.length - kept.length)) };
      },
    }),
  };
  return new Proxy(backend, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in wrapped) return (wrapped as Record<string, unknown>)[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
