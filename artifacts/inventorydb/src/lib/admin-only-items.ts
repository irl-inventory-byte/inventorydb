/**
 * Rigs whose ID starts with "IC-D" are admin-only: only an admin can send, receive or transfer them.
 * Every other login gets an error and nothing is saved.
 */
export const isAdminOnlyItem = (itemId: string) => /^IC-D/i.test(itemId.trim());

/** The error for a non-admin trying to move admin-only rigs, or null when there are none in the list. */
export function adminOnlyError(role: string, itemIds: string[]): string | null {
  if (role === "admin") return null;
  const blocked = itemIds.filter(isAdminOnlyItem);
  if (!blocked.length) return null;
  const shown = blocked.slice(0, 5).join(", ");
  return `Only an admin can send or receive IC-D rigs: ${shown}${blocked.length > 5 ? ` and ${blocked.length - 5} more` : ""}. Nothing was saved.`;
}
