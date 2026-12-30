import Link from "next/link";
import type { teamCardSplit } from "@/lib/rig-team-cards";
import { n } from "./charts";
import styles from "./dashboard.module.css";

function amounts({ count, pct }: { count: number; pct: number }) {
  return <span className={styles.teamAmounts}><b>{n(count)}</b><small>{pct}%</small></span>;
}

export default function TeamCards({ groups }: { groups: ReturnType<typeof teamCardSplit> }) {
  return groups.map(group => {
    const href = (storage?: string) => `/inventory?${new URLSearchParams({
      type: "sd_card", rigCards: group.colour, ...(storage && { storage }),
    })}`;
    return (
      <div className={styles.teamColour} key={group.colour} role="group" aria-label={`${group.colour} SD cards`}>
        <Link href={href()} prefetch={false}>
          <span className={styles.teamColourLabel} data-colour={group.colour}>{group.colour}</span>
          {amounts(group)}
        </Link>
        <div className={styles.teamSizes} role="group" aria-label={`${group.colour} storage split`}>
          {group.sizes.map(size => (
            <Link key={size.storage} href={href(size.storage)} prefetch={false} className={styles.teamCapacity}
              aria-label={`${group.colour} ${size.storage}: ${n(size.count)} ${size.count === 1 ? "card" : "cards"}, ${size.pct}% of ${group.colour}`}>
              <span>{size.storage}</span>
              {amounts(size)}
            </Link>
          ))}
        </div>
        {group.check > 0 && <p className={styles.sizeCheck}>Check saved size: {n(group.check)}</p>}
      </div>
    );
  });
}
