import type { Item } from "./schema";

export function belongsToTeam(item: Item, team: "rig" | "productivity", hubs: ReadonlySet<string>) {
  if (item.status === "with_rig") return (item.sub_team || "rig") === team;
  return item.status === "in_stock" && hubs.has(item.current_hub);
}

function details(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Older cards may not have valid saved details.
  }
  return {};
}

function capacityOf(value: unknown) {
  const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  const size = text.replace(/\s+/g, "").toUpperCase();
  if (size === "512GB" || size === "512") return "512 GB";
  if (size === "256GB" || size === "256") return "256 GB";
  return text || "Unknown";
}

export const cardStorage = (raw: string) => capacityOf(details(raw).capacity);

// Keep the Rig team dashboard convention: unset colours are grouped with Black.
export function teamCardColour(value: unknown) {
  return typeof value === "string" && value.trim().toLowerCase() === "green" ? "Green" : "Black";
}

export function teamCardSplit(items: readonly Item[]) {
  const groups = {
    Black: { count: 0, sizes: { "256 GB": 0, "512 GB": 0 }, check: 0 },
    Green: { count: 0, sizes: { "512 GB": 0 }, check: 0 },
  };
  for (const item of items) {
    if (item.item_type !== "sd_card") continue;
    const attrs = details(item.attributes);
    const colour = teamCardColour(attrs.card_type);
    const size = capacityOf(attrs.capacity);
    groups[colour].count++;
    if (size === "512 GB") groups[colour].sizes["512 GB"]++;
    else if (colour === "Black" && size === "256 GB") groups.Black.sizes["256 GB"]++;
    else groups[colour].check++;
  }
  const total = groups.Black.count + groups.Green.count;
  if (!total) return [];
  return (["Black", "Green"] as const).map(colour => {
    const { count, sizes, check } = groups[colour];
    return {
      colour, count, check, pct: Math.round(count * 100 / total),
      sizes: Object.entries(sizes).map(([storage, amount]) => ({
        storage, count: amount, pct: count ? Math.round(amount * 100 / count) : 0,
      })),
    };
  });
}
