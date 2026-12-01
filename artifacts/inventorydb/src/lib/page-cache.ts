import { after } from "next/server";
import { dataVersion } from "./store/version";

/**
 * Reuse the result of a heavy page render for a short time.
 *
 * The dashboard works through the whole event history (~350K rows) on every load, which takes several
 * hundred ms of CPU. The server is a single Node.js process, so while one dashboard is being worked out every
 * other click from every other user waits. With this:
 *   - the same view (same login, same role, same filters) opened again within `ttlMs` is returned at once;
 *   - the same view requested by several tabs at the same moment is worked out only once;
 *   - with `staleMs`: a result older than `ttlMs` (but younger than `staleMs`) is still returned at once, and
 *     a fresh one is worked out right after the response has been sent (Next's `after`), ready for the next
 *     visit. So the numbers shown can be one visit behind, never older than `staleMs`;
 *   - anything this server saves (dataVersion) makes every kept result stale immediately, so a page shown
 *     right after a send/receive/edit is always fresh (that view waits for a new render).
 *
 * The render function must not read cookies or headers itself (it may run after the response): read the
 * login before calling this and pass it in.
 */
interface Entry<T> {
  at: number;
  version: number;
  value: Promise<T>;
  keepUntil: number; // when the entry may be dropped (at + max(ttlMs, staleMs))
  ok: boolean; // the render finished without error: only such a result may be shown stale
  refreshing: boolean; // a background re-render has been scheduled
}

const g = globalThis as unknown as { __pageCache?: Map<string, Entry<unknown>> };
const cache = (g.__pageCache ??= new Map());
const MAX_ENTRIES = 200;

function put<T>(key: string, version: number, value: Promise<T>, life: number): Entry<T> {
  const at = Date.now();
  const entry: Entry<T> = { at, version, value, keepUntil: at + life, ok: false, refreshing: false };
  cache.delete(key);
  cache.set(key, entry);
  value.then(
    () => {
      entry.ok = true;
    },
    // A failed render (error, redirect) is never kept.
    () => {
      if (cache.get(key) === entry) cache.delete(key);
    },
  );
  return entry;
}

export function cachedRender<T>(
  key: string,
  ttlMs: number,
  render: () => Promise<T>,
  opts: { staleMs?: number } = {},
): Promise<T> {
  const now = Date.now();
  const version = dataVersion();
  const life = Math.max(ttlMs, opts.staleMs ?? 0);
  const hit = cache.get(key) as Entry<T> | undefined;
  if (hit && hit.version === version) {
    const age = now - hit.at;
    if (age < ttlMs) return hit.value;
    if (opts.staleMs && age < opts.staleMs && hit.ok) {
      if (!hit.refreshing) {
        hit.refreshing = true;
        after(async () => {
          const started = dataVersion();
          const t0 = Date.now();
          try {
            const value = await render();
            console.log(`[page-cache] refreshed in the background in ${Date.now() - t0}ms`);
            // Only replace what is still there; a write since then already made the kept result stale.
            if (cache.get(key) === hit) put(key, started, Promise.resolve(value), life).ok = true;
          } catch (err) {
            hit.refreshing = false;
            console.error("[page-cache] background render failed:", err);
          }
        });
      }
      return hit.value;
    }
  }

  const value = render();
  put(key, version, value, life);

  // Drop expired entries, then the oldest ones if there are still too many.
  for (const [k, e] of cache) {
    if (now >= e.keepUntil || e.version !== version) cache.delete(k);
  }
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  return value;
}
