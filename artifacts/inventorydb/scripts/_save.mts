// Load-test helper (temporary): times appending one 50-card batch of events to the events table, then removes it.
import { PostgresBackend, createPool } from "../src/lib/store/postgres";
const pool = createPool(process.env.DATABASE_URL!);
const b = new PostgresBackend(pool);
const rows = Array.from({ length: 50 }, (_, i) => ({
  event_id: `LTSAVE-${i}`, batch_id: "LTSAVE", item_id: `X-${i}`, action: "check_out", from_person: "", to_person: "", hub: "",
  status_after: "with_fo", occurred_at: "2026-12-04T09:00:00+05:30", recorded_at: "2026-12-04T09:00:00+05:30",
  recorded_by: "loadtest", note: "", from_id: "", to_id: "", from_hub: "",
}));
for (let k = 0; k < 3; k++) {
  const t = Date.now();
  await b.append("events", rows.map((r) => ({ ...r, event_id: `${r.event_id}-${k}` })));
  console.log("append 50 events:", Date.now() - t, "ms");
}
await pool.query("delete from events where batch_id = 'LTSAVE'");
await pool.end();
