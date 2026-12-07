/**
 * Advisory lock keys (single bigint key) that keep each kind of full rebuild to one at a time across server
 * processes. Every kept table has its OWN key on purpose: the rebuilds touch different tables and do not
 * depend on each other, so they run side by side. They used to share one key, which made the receipts
 * rebuild wait (about half an hour at 15M events) behind the item summaries and field usage rebuilds after a
 * fresh database or a layout change, while the Receipts page was served from the raw events meanwhile.
 *
 * Running them side by side is safe:
 *  - every rebuild (event totals included: its pieces, fills, prunes and repairs hold saves on its lock
 *    connection) does its work on the connection that holds its key, so each uses one pool connection, leaving
 *    at least half of the small pool (createPool) for pages and saves; scripts/test-rebuilds-together.mts checks
 *    this with all four running at once, and that page reads still finish in their usual time;
 *  - the pieces that hold saves (`lock table events, items in share mode`: receipts, field usage) share that
 *    lock with each other, so they never wait for one another; saves wait for whichever piece is running,
 *    each piece being short. Item summaries lock only the items of their piece, like saves.
 *
 * Keep the values distinct from each other and from the other advisory keys: READ_LOCK (815_204_773,
 * fo-checkouts.ts) and the two-int per-item / per-batch lock classes (81_520, 815_204, 815_205, and receipts'
 * per-batch class 815_204_772 — a two-int key, a separate key space from the single-key locks below).
 */
export const REBUILD_LOCKS = {
  /** Event totals (event-totals.ts): full recounts and the hourly repairs. */
  eventTotals: 815_204_771,
  /** Item summaries (item-summaries.ts). */
  itemSummaries: 815_204_772,
  /** Receipts (receipt-heads.ts). */
  receipts: 815_204_774,
  /** Field usage: FO check-outs, their day rows and spans (fo-checkouts.ts). */
  foCheckouts: 815_204_775,
} as const;

/**
 * The next piece's size from how long this one took: aiming for `target` ms, at most doubling or halving per
 * piece (one slow piece, e.g. a cold read, doesn't shrink it to nothing), between `min` and `max`.
 */
export function nextPieceSize(size: number, ms: number, target: number, min: number, max: number): number {
  const want = Math.round((size * target) / Math.max(ms, 1));
  return Math.max(min, Math.min(max, size * 2, Math.max(Math.floor(size / 2), want)));
}
