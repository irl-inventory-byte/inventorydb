import Link from "next/link";
import { requireRole } from "@/lib/authz";
import { readHardwareItems } from "@/lib/hardware-sheet";
import styles from "../admin/admin.module.css";
import Parts from "./Parts";

export const metadata = { title: "Hardware Items | IRL Inventory" };

export default async function HardwareItems() {
  const user = await requireRole("admin", "hardware");
  const admin = user.role === "admin";
  const result = await readHardwareItems();
  return <main className={styles.pageWide}>
    <p className={styles.back}><Link href={admin ? "/?open=hardware" : "/"}>← {admin ? "Hardware" : "Home"}</Link></p>
    <h1>Hardware Items</h1>
    <Parts {...result} />
  </main>;
}
