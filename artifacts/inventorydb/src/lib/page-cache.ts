import { dataVersion } from "./store/version";

/**
 * Reuse the result of a heavy page render for a short time.
 *
 * The dashboard works through the whole event history (~350K rows) on every load, which takes several
 * seconds of CPU. The server is a single Node.js process, so while one dashboard is being worked out every
 * other click from every other user waits. With this:
 *   - the same view (same login, same role, same filters) opened again within `ttlMs` is returned at once;
 *   - the same view requested by several tabs at the same moment is worked out only once;
 *   - anything this server saves (dataVersion) makes every kept result stale immediately, so a page shown
 *     right after a send/receive/edit is always fresh. Changes made outside the app (directly in Supabase)
 *     show up within `ttlMs`.
 */
interface Entry<T> {
  at: number;
  version: number;
  value: Promise<T>;
}

const g = globalThis as unknown as { __pageCache?: Map<string, Entry<unknown>> };
const cache = (g.__pageCache ??= new Map());
const MAX_ENTRIES = 200;

export function cachedRender<T>(key: string, ttlMs: number, render: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const version = dataVersion();
  const hit = cache.get(key) as Entry<T> | undefined;
  if (hit && hit.version === version && now - hit.at < ttlMs) return hit.value;

  const value = render();
  const entry: Entry<T> = { at: now, version, value };
  cache.delete(key);
  cache.set(key, entry);
  // A failed render (error, redirect) is never kept.
  value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });

  // Drop expired entries, then the oldest ones if there are still too many.
  for (const [k, e] of cache) {
    if (now - e.at >= ttlMs || e.version !== version) cache.delete(k);
  }
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  return value;
}
