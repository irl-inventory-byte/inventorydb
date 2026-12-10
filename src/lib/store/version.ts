/**
 * A counter that moves every time this server writes anything (send, receive, edit, delete…).
 * Computed page results (see lib/page-cache.ts) remember the counter they were built with and are thrown
 * away as soon as it moves, so a page shown right after saving never reuses numbers from before the save.
 * Kept on globalThis so it survives hot reloads in development, like the store itself.
 */
const g = globalThis as unknown as { __dataVersion?: number };

export function dataVersion(): number {
  return g.__dataVersion ?? 0;
}

export function bumpDataVersion(): void {
  g.__dataVersion = (g.__dataVersion ?? 0) + 1;
}
