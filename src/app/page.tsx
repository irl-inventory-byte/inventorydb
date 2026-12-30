import LiveTripLocation from "./ifo-trip/LiveTripLocation";
import Image from "next/image";
import Link from "next/link";
import RoleSwitch from "./RoleSwitch";
import xmas from "./christmas/christmas.module.css";
import SantaHat from "./christmas/SantaHat";
import Scene from "./christmas/Scene";
import FlyingSanta from "./christmas/FlyingSanta";
import Snow from "./christmas/Snow";
import { CHRISTMAS_THEME } from "./christmas/theme";
import GeoCapture from "./GeoCapture";
import { IC_TRANSFER_ROLES, INVENTORY_ROLES, ITEM_STATUS_ROLES, MY_DASHBOARD_ROLES, RECEIVE_ROLES, RSM_TILES, SEND_ROLES, VIEW_ROLES } from "@/lib/access";
import { signOut } from "@/auth";
import { DATABASE_MOVE_OWNER, isDatabaseMoveOwner, requireRole } from "@/lib/authz";
import { ROLE_LABELS, one } from "@/lib/labels";
import type { Role } from "@/lib/schema";
import { formatIst, istTimestamp } from "@/lib/time";
import { TRAVEL_DESK_EMAILS, TRAVEL_ROLES } from "@/lib/travel";
import { canManageDemoRigs } from "@/lib/rsm";
import { readEmailSettingsProblem, type EmailSettingsProblem } from "@/lib/receipt-email-alert";
import { IFO_DESK_EMAILS } from "@/lib/ifo-trip";
import { travelIfoTile } from "@/lib/ifo-access";
import styles from "./dashboard/dashboard.module.css";
import { Icon, type IconName } from "./dashboard/icons";

interface Tile {
  href: string;
  title: string;
  desc: string;
  icon: IconName;
  roles: Role[];
  /** Shown for these logins too, whatever their role. */
  emails?: string[];
  /** Only the approved demo rig accounts may see this tile. */
  demoRigOnly?: boolean;
}

/**
 * ADMIN TILE GROUPS (user 2026-12-23: the admin home was too crowded). For the Admin role these tiles sit behind
 * one group tile each, which opens the home page with `?open=<group>` showing just that group's tiles. A tile can be
 * in two groups (Hardware Maintenance and Shared Lifecycle & RCA are in QC and Hardware, as asked). Members match by
 * title, since the three Finch tiles share one link. Other roles keep every tile on the home page.
 */
interface TileGroup {
  key: string;
  title: string;
  desc: string;
  icon: IconName;
  members: string[];
}
const ADMIN_GROUPS: TileGroup[] = [
  {
    key: "qc",
    title: "Quality check",
    desc: "Rig checks, QC Fail to Hardware, QC checkout tracker, QC dashboard, QC Station, Hardware Maintenance and Lifecycle & RCA.",
    icon: "check",
    members: ["QC Handoff and Labelling Process", "Rig checks", "QC Fail to Hardware", "QC checkout tracker", "QC dashboard", "QC Station", "Hardware Maintenance", "Shared Lifecycle & RCA"],
  },
  {
    key: "hardware",
    title: "Hardware",
    desc: "Hardware Maintenance, Shared Lifecycle & RCA and Hardware Items.",
    icon: "wrench",
    members: ["Hardware Maintenance", "Shared Lifecycle & RCA", "Hardware Items"],
  },
  {
    key: "hub",
    title: "Hub (overview and audit)",
    desc: "Hub overview, City / Hub Audit and Rig Audit.",
    icon: "pin",
    members: ["Hub overview", "City / Hub Audit", "Rig Audit"],
  },
  {
    key: "travel",
    title: "Travel & IFO",
    desc: "Travel Desk, IFO trips and IFO arrivals, all in one place.",
    icon: "send",
    members: ["Travel Desk", "IFO trips", "IFO arrivals"],
  },
];

/** Admin home order (user 2026-12-23): these tiles first, in this order; the rest follow as before. */
const ADMIN_FIRST = ["My dashboard", "Dashboard", "Inventory", "Item status", "Quality check", "Hardware", "Receipts", "Needs attention"];
function leadWith(tiles: Tile[], first: string[]): Tile[] {
  const rank = (t: Tile) => (first.includes(t.title) ? first.indexOf(t.title) : first.length);
  return tiles.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || a.i - b.i).map((x) => x.t);
}

/** The home tiles with each group (2+ members visible) folded into one group tile, placed at its first member. */
function foldGroups(tiles: Tile[], groups: TileGroup[]): Tile[] {
  const live = groups.filter((g) => tiles.filter((t) => g.members.includes(t.title)).length > 1);
  const done = new Set<string>();
  return tiles.flatMap((t) => {
    const mine = live.filter((g) => g.members.includes(t.title));
    if (mine.length === 0) return [t];
    return mine
      .filter((g) => !done.has(g.key) && done.add(g.key))
      .map((g): Tile => ({ href: `/?open=${g.key}`, title: g.title, desc: g.desc, icon: g.icon, roles: ["admin"] }));
  });
}

// One shared Finch Canvas holds the QC Station, Hardware Maintenance and Lifecycle & RCA areas.
const FINCH_RIG_OPS_CANVAS_URL = "https://finch.instawork.com/canvas/share/YlLZKVeIM4tTIoGBZnM_Hg";

// A tile only shows for the configured roles.
const WORK: Tile[] = [
  {
    href: "/dashboard/my",
    title: "My dashboard",
    desc: "View my sent items, received items, corrections and activity history.",
    icon: "chart",
    roles: MY_DASHBOARD_ROLES,
  },
  {
    href: "/dashboard",
    title: "Dashboard",
    desc: "Live stock by hub, status and person, with the hub tree.",
    icon: "chart",
    roles: VIEW_ROLES,
  },
  {
    href: "/inventory",
    title: "Inventory",
    desc: "Search, filter and open any item and its history.",
    icon: "list",
    roles: INVENTORY_ROLES,
  },
  {
    href: "/item-status",
    title: "Item status",
    desc: "Last status of every item, all together and split by type. Download as Excel.",
    icon: "layers",
    roles: ITEM_STATUS_ROLES,
  },
  {
    // Only mjoshi@ (user 2026-12-23): items retired before that are active again.
    href: "/back-from-retired",
    title: "Back from retired",
    desc: "Items that were retired before and are now back: in stock, with an FO / IFO, and so on.",
    icon: "layers",
    roles: [],
    emails: [DATABASE_MOVE_OWNER],
  },
  {
    href: "/handover/receipts",
    title: "Receipts",
    desc: "View and download every receipt. Admins can edit or delete.",
    icon: "database",
    roles: VIEW_ROLES,
  },
  {
    href: "/rigs",
    title: "Rig checks",
    desc: "Every rig with its QC result and latest hardware update.",
    icon: "check",
    roles: ["admin", "im", "hardware", "qc"],
  },
  {
    href: "/qc/labels",
    title: "QC Handoff and Labelling Process",
    desc: "Hand over rigs, print labels and review each IC’s history.",
    icon: "truck",
    roles: ["admin", "im", "qc", "hardware"],
  },
  {
    href: "/qc/handover",
    title: "QC Fail to Hardware",
    desc: "Hand QC-failed rigs over to the hardware team.",
    icon: "truck",
    roles: ["admin", "qc"],
  },
  {
    href: "/qc-tracker",
    title: "QC checkout tracker",
    desc: "Ops books rigs for an FO, QC prepares them, IM hands them over. Live status and Excel download.",
    icon: "check",
    // Every role (user, 2026-12-16); only the tracker teams can save in it.
    roles: ["admin", "im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic"],
  },
  {
    href: "/qc-dashboard",
    title: "QC dashboard",
    desc: "Every QC check from the QC sheet: pass and fail, cities, fail reasons and operators.",
    icon: "chart",
    roles: ["admin", "qc"],
  },
  {
    href: "/demo-rigs",
    title: "Demo rigs",
    desc: "Who has which demo rig: rigs with RSMs, on the way, days held. Download as Excel.",
    icon: "users",
    roles: [],
    demoRigOnly: true,
  },
  {
    href: "/attention",
    title: "Needs attention",
    desc: "Items an FO, IFO, rig team or internal person has held too long, or sent to a hub and not received.",
    icon: "alert",
    // Visible to every role now (was ["admin", "im"]).
    roles: ["admin", "im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic"],
  },
  {
    href: "/rigs/unknown",
    title: "Rig Audit",
    desc: "Rigs with no activity for 2+ days: where they are, who has them, why, with a photo.",
    icon: "alert",
    roles: ["admin", "im", "hardware","qc"],
  },
  {
    href: FINCH_RIG_OPS_CANVAS_URL,
    title: "QC Station",
    desc: "Access QC station activity, check-ins, check-outs and QC results.",
    icon: "check",
    roles: ["admin", "qc", "hardware"],
  },
  {
    href: FINCH_RIG_OPS_CANVAS_URL,
    title: "Hardware Maintenance",
    desc: "Access hardware maintenance, repair activity and repair history.",
    icon: "wrench",
    roles: ["admin", "hardware", "qc"],
  },
  {
    href: FINCH_RIG_OPS_CANVAS_URL,
    title: "Shared Lifecycle & RCA",
    desc: "Access Fleet Overview, Rig Explorer, Lifecycle Analytics and Evidence Centre.",
    icon: "chart",
    roles: ["admin", "im", "qc", "hardware"],
  },
  {
    href: "/hardware-items",
    title: "Hardware Items",
    desc: "View parts, thresholds, order quantities and latest counts.",
    icon: "list",
    roles: ["admin", "hardware"],
  },
  {
    href: "/dashboard/hub-overview",
    title: "Hub overview",
    desc: "Each city's hub: address and map, rent, IM, team, stock, busy hours, facilities and photos.",
    icon: "pin",
    // Everyone can view; IMs (own city) and admins can add photos.
    roles: ["admin", "im", "ifo", "fo", "rig", "hardware", "qc", "internal", "ic"],
  },
  {
    href: "/audit",
    title: "City / Hub Audit",
    desc: "Every SD card, rig and mobile with no activity for 1+ day, by city and hub.",
    icon: "pin",
    // VIEW_ROLES minus "internal" and "ic" — neither gets this tile (per request), but both still get
    // Dashboard and Receipts, which stay on the full VIEW_ROLES list.
    roles: VIEW_ROLES.filter((r) => r !== "internal" && r !== "ic"),
  },
  {
    href: "/rsm",
    title: "My demo rigs",
    desc: "Scan a demo rig's QR to take it, scan again to return it.",
    icon: "send",
    roles: ["rsm"],
  },
  {
    href: "/handover/send",
    title: "Send items",
    desc: "Hand items to an IM, IFO, FO, the rig team, QC or hardware team.",
    icon: "send",
    roles: SEND_ROLES,
  },
  {
    href: "/ic/transfer",
    title: "Transfer FO to FO",
    desc: "Move items from one field officer straight to another. Emails the receipt to both.",
    icon: "send",
    roles: IC_TRANSFER_ROLES,
  },
  {
    href: "/handover/receive",
    title: "Receive items",
    desc: "Take items back into stock, or (QC / hardware) receive rigs sent to you.",
    icon: "inbox",
    roles: RECEIVE_ROLES,
  },
  {
    href: "/fo-assets",
    title: "FO Assets",
    desc: "Every FO/IFO with mobile number and current assets, or drill into one person.",
    icon: "search",
    roles: ["admin", "im"],
  },
  {
    href: "/travel",
    title: "Travel Desk",
    desc: "Travel expense report from the MMT Bookings sheet: spend by mode, city, day and booking desk.",
    icon: "truck",
    roles: TRAVEL_ROLES,
    emails: TRAVEL_DESK_EMAILS,
  },
  {
    href: "/ifo-trip",
    title: "My trip",
    desc: "Items you're carrying, items receipt, and photo + location check-ins until you reach the hub.",
    icon: "truck",
    roles: ["ifo"],
  },
  {
    href: "/ifo-trips",
    title: "IFO trips",
    desc: "Create a trip for an IFO with the items they carry, and see where each IFO is now.",
    icon: "truck",
    roles: [],
    // Only the IFO desk logins (user, 2026-12-19), whatever their role; other admins don't see it.
    emails: IFO_DESK_EMAILS,
  },
  {
    href: "/ifo-trips/arrivals",
    title: "IFO arrivals",
    desc: "IFOs coming to your city: where they are, ETA to the hub, and the item count check on arrival.",
    icon: "inbox",
    roles: ["admin", "im"],
  },
  {
    href: "/admin/people",
    title: "Manage people",
    desc: "The IMs, IFOs, FOs and rig team.",
    icon: "users",
    // IC: sees and adds FOs only (see admin/people).
    roles: ["admin", "im", "ic"],
  },
];

const ADMIN: Tile[] = [
  {
    href: "/admin/hubs",
    title: "Manage hubs",
    desc: "Add hubs and arrange the hierarchy.",
    icon: "pin",
    roles: ["admin"],
  },
  {
    href: "/admin/users",
    title: "Manage users",
    desc: "Who can sign in, and as what.",
    icon: "shield",
    roles: ["admin"],
  },
  {
    href: "/admin/deletions",
    title: "Deleted items log",
    desc: "Which admin deleted which item, and when.",
    icon: "clock",
    roles: ["admin"],
  },
  {
    href: "/admin/corrections",
    title: "Correction entries",
    desc: "Every item corrected by hand: what changed, when, and who did it.",
    icon: "clock",
    roles: ["admin"],
  },
  {
    href: "/admin/database-move",
    title: "Move database",
    desc: "Copy the data from Supabase to Replit's database, check it, and switch over.",
    icon: "shield",
    roles: ["admin"],
  },
  {
    href: "/admin/login-locations",
    title: "Login Locations",
    desc: "Where each sign-in happened, from the browser's location prompt.",
    icon: "pin",
    roles: ["admin"],
  },
  {
    href: "https://web.ezykam.com/login",
    title: "CCTV Audit",
    desc: "Opens the CCTV portal in a new tab.",
    icon: "activity",
    roles: ["admin"],
  },
];

function Section({
  label,
  tiles,
}: {
  label: string;
  tiles: Tile[];
}) {
  if (tiles.length === 0) return null;

  return (
    <>
      <p className={styles.sectionLabel}>{label}</p>

      <div className={styles.menuGrid}>
        {tiles.map((t) => (
          <Link
            key={`${t.href}|${t.title}`}
            prefetch={false}
            href={t.href}
            className={CHRISTMAS_THEME ? `${styles.menuItem} ${xmas.tile}` : styles.menuItem}
            {...(t.href.startsWith("http") ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            <span className={CHRISTMAS_THEME ? `${styles.menuIcon} ${xmas.icon}` : styles.menuIcon}>
              <Icon name={t.icon} size={22} />
            </span>

            <span className={styles.menuBody}>
              <span className={styles.menuTitle}>
                {t.title}
              </span>

              <span className={styles.menuDesc}>
                {t.desc}
              </span>
            </span>
          </Link>
        ))}
      </div>
    </>
  );
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ denied?: string | string[]; viewonly?: string | string[]; open?: string | string[] }>;
}) {
  const user = await requireRole();
  const sp = await searchParams;

  const email = user.email ?? "";
  const initials = [email.split("@")[0] || "?"]
    .slice(0, 2)
    .map((s) => s[0].toUpperCase())
    .join("");

  // Good morning / afternoon / evening, by the hour in India.
  const hour = Number(istTimestamp().slice(11, 13));

  const greeting =
    hour < 12
      ? "Good morning"
      : hour < 17
        ? "Good afternoon"
        : "Good evening";

  // An IFO sees only their trip tile (user, 2026-12-19).
  const workTiles =
    user.role === "ifo" ? WORK.filter((t) => t.href === "/ifo-trip" || travelIfoTile(user, t.href)) : user.role === "rsm" ? WORK.filter((t) => RSM_TILES.includes(t.href)) : WORK;

  // Admins see when receipt emails can't go out because of a settings mistake (only in the server log
  // otherwise, since a handover still saves when its email fails). A read problem just hides the notice.
  let emailProblem: EmailSettingsProblem | null = null;
  if (user.role === "admin") {
    try {
      emailProblem = await readEmailSettingsProblem();
    } catch (e) {
      console.error("[home] Could not read the receipt email notice:", e);
    }
  }

  const visibleWork = workTiles.filter(
    // In the IC role only the IC tiles show, even for logins named in a tile's emails (e.g. Travel Desk).
    (t) => t.demoRigOnly ? canManageDemoRigs(user) :
      t.roles.includes(user.role) || travelIfoTile(user, t.href) ||
      (user.role !== "ic" && user.role !== "ifo" && (t.emails?.includes(email.toLowerCase()) ?? false)),
  );
  // Admins: related tiles sit behind group tiles (ADMIN_GROUPS); `?open=<group>` shows one group's tiles.
  const groups = user.role === "admin" ? ADMIN_GROUPS : [];
  const openGroup = groups.find((g) => g.key === one(sp.open));
  const shownWork = openGroup
    ? visibleWork.filter((t) => openGroup.members.includes(t.title))
    : leadWith(foldGroups(visibleWork, groups), user.role === "admin" ? ADMIN_FIRST : []);

  return (
    <div
      className={CHRISTMAS_THEME ? `${styles.root} ${xmas.page}` : styles.root}
    >
      <GeoCapture />
      {CHRISTMAS_THEME && <Scene />}
      {CHRISTMAS_THEME && <Snow />}
      {CHRISTMAS_THEME && <FlyingSanta />}
      <main className={styles.wrap} style={CHRISTMAS_THEME ? { position: "relative", zIndex: 1 } : undefined}>
        <div className={styles.top}>
          <div className={styles.brand}>
            <span
              className={CHRISTMAS_THEME ? `${styles.brandIconPlain} ${xmas.logo}` : styles.brandIconPlain}
              style={{ background: "var(--surface-1)", padding: "8px 10px", width: "auto", height: "auto" }}
            >
              <Image src="/Instawork.svg" alt="Instawork" width={140} height={22} style={{ width: "auto", height: 20 }} />
              {CHRISTMAS_THEME && <SantaHat />}
            </span>

            <div>
              {CHRISTMAS_THEME && <p className={xmas.greeting}>🎄 Merry Christmas!</p>}
              <h1>IRL Inventory Dashboard</h1>

              <p className={styles.subtitle}>
                {greeting}. Tracking Inventory Across Hubs.
              </p>
            </div>
          </div>

          <div className={styles.actions}>
            {/* Logins with a secondary role switch between their two roles here, next to their name. */}
            <RoleSwitch role={user.role} primaryRole={user.primaryRole} secondaryRole={user.secondaryRole} back="/" festive={CHRISTMAS_THEME} />
            <div className={styles.userChip}>
              <span
                className={styles.avatar}
                aria-hidden
              >
                {initials}
              </span>

              <span className={styles.userMeta}>
                <strong>{email}</strong>
                <span>
                  {ROLE_LABELS[user.role]}
                  {user.secondaryRole && user.secondaryRole !== user.primaryRole && (
                    <> · also {ROLE_LABELS[user.role === user.secondaryRole ? user.primaryRole : user.secondaryRole]}</>
                  )}
                </span>
              </span>
            </div>

            <form
              action={async () => {
                "use server";
                await signOut({ redirectTo: "/login" });
              }}
            >
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnReset}`}
              >
                <Icon name="logout" size={16} />
                {" "}Sign out
              </button>
            </form>
          </div>
        </div>

        {user.role === "ifo" && <LiveTripLocation />}
        {/* No tiles at all means the login's role is not one the app knows. Say so instead of a blank page. */}
        {!ROLE_LABELS[user.role] && (
          <p className={styles.banner}>
            Your login has no valid role
            {user.roleRaw ? ` (the users tab says “${user.roleRaw}”)` : ""}. Ask an admin to set your role on
            Manage users, then sign out and sign in again.
          </p>
        )}

        {emailProblem && (
          <p className={styles.banner} role="alert" style={{ borderColor: "#dc2626" }}>
            <strong>Receipt emails are not being sent.</strong> {emailProblem.message}
            <br />
            Last failed {formatIst(emailProblem.lastAt)} IST
            {emailProblem.batchId ? ` (batch ${emailProblem.batchId})` : ""}
            {emailProblem.since !== emailProblem.lastAt ? `, failing since ${formatIst(emailProblem.since)} IST` : ""}.
            Handovers still save normally. Fix the setting, then open{" "}
            <a href="/api/receipt-test">the receipt test</a> to send one; this notice clears once an email goes out.
          </p>
        )}

        {one(sp.viewonly) && (
          <p className={styles.banner}>
            Your login is view only, so nothing was saved.
          </p>
        )}

        {one(sp.denied) && (
          <p className={styles.banner}>
            Your role can&apos;t open that page.
          </p>
        )}

        {openGroup ? (
          <>
            <p className={styles.back} style={{ margin: "4px 0 0" }}>
              <Link href="/">← Home</Link>
            </p>
            <Section label={openGroup.title} tiles={shownWork} />
          </>
        ) : (
          <>
            <Section label="Work" tiles={shownWork} />

            <Section
              label="Admin"
              tiles={ADMIN.filter(
                (t) =>
                  t.roles.includes(user.role) &&
                  (t.href !== "/admin/database-move" || isDatabaseMoveOwner(user.email)),
              )}
            />
          </>
        )}
      </main>
    </div>
  );
}