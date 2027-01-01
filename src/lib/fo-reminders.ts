import type { Pool } from "pg";
import { getSwitching } from "./store";
import { istDate, istTimestamp } from "./time";
import { opsDirectory, reminderEmail, sendReminder, type ReminderMail, type Visit } from "./fo-reminder-email";

const delay = 30 * 60_000;
const prefix = "fo-no-report:";
const enabledKey = "fo-reminders-enabled";
const eligible = `q.reported_at='' and q.late_comment='' and q.cancel_at='' and q.leave_at=''
  and q.issued_at='' and q.issue_batch='' and q.exit_at=''`;
type Database = Pick<Pool, "query">;
type Candidate = Visit & { previous: string | null };

// A first publish must not email a backlog of already overdue tickets. Keep
// the activation time across restarts so an outage doesn't lose today's visits.
async function activation(db: Database, now: Date) {
  const existing = await db.query("select value from settings where key=$1",[enabledKey]);
  if (existing.rowCount) return existing.rows[0].value as string;
  const start = istTimestamp(new Date(now.getTime() - 59_999));
  const result = await db.query(`insert into settings (key,value,updated_at,updated_by)
    values ($1,$2,$3,'fo-reminders') on conflict (key) do nothing returning value`,
    [enabledKey,start,istTimestamp(now)]);
  if (result.rowCount) return start;
  const {rows} = await db.query("select value from settings where key=$1",[enabledKey]);
  return rows[0].value as string;
}

// Only repeat a send if SMTP clearly didn't accept it. With a lost connection
// after DATA, delivery is uncertain and sending again could duplicate mail.
function safeToRetry(error: unknown) {
  const smtp = error as { code?: string; command?: string; responseCode?: number } | null;
  return !!smtp && ((!!smtp.responseCode && smtp.responseCode >= 400 && smtp.responseCode < 500) ||
    smtp.command === "CONN" || ["EDNS","ECONNECTION"].includes(smtp.code ?? ""));
}

export async function checkFoReminders(db: Database, send: (message: ReminderMail) => Promise<void>,
  origin: string, clock: () => Date = () => new Date()) {
  const now = clock();
  const today = istDate(now);
  const enabled = await activation(db,now);
  const earliest = Math.max(Date.parse(`${today}T00:00:00+05:30`),Date.parse(enabled) - delay);
  const latest = now.getTime() - delay;
  if (latest < earliest) return;
  // report_at is always stored by bookingFields as an IST ISO timestamp.
  const {rows} = await db.query<Candidate>(`select q.booking_id, q.fo_name, q.created_by_name,
      q.report_at, q.hub, coalesce(nullif(h.name,''),h.city,'') as location, s.value as previous
    from qc_tracker q left join hubs h on h.hub_id=q.hub
    left join settings s on s.key=$1 || q.booking_id
    where ${eligible} and q.report_at between $2 and $3
      and (s.key is null or (s.value in ('retry1','retry2') and s.updated_at <= $4))
    order by q.report_at,q.booking_id`,
    [prefix,istTimestamp(new Date(earliest)),istTimestamp(new Date(latest)),istTimestamp(new Date(now.getTime()-60_000))]);
  if (!rows.length) return;
  const directory = await db.query<{email:string;name:string|null}>(`select u.email,p.name
    from users u left join people p on (p.person_id=u.person_id or
      (u.person_id='' and lower(trim(p.linked_user))=lower(trim(u.email))))
    where u.active<>'false' and (p.active is null or p.active<>'false')
      and (u.role in ('admin','ic') or u.secondary_role='ic')`);
  const resolve = opsDirectory(directory.rows);
  let sent = 0, unresolved = 0;
  async function deliver(visit: Candidate) {
    const recipients = resolve(visit.created_by_name);
    if (!recipients.length) { unresolved++; return; }
    const at = clock();
    const due = Date.parse(visit.report_at) + delay;
    if (istDate(at) !== today || !Number.isFinite(due) || due > at.getTime() || due < Date.parse(enabled)) return;
    const message = reminderEmail(visit,recipients,at,origin);
    const key = prefix + visit.booking_id;
    // Recheck arrival, reason and assignment right before sending. A unique
    // claim prevents duplicate ticks/VM overlap without holding a ticket lock
    // or a database connection while waiting for the mail server.
    const claim = await db.query(`insert into settings as s (key,value,updated_at,updated_by)
      select $1,'sending',$2,'fo-reminders' from qc_tracker q
      where q.booking_id=$3 and q.report_at=$4 and q.created_by_name=$5 and q.fo_name=$6 and q.hub=$7
        and ${eligible}
      on conflict (key) do update set value='sending',updated_at=excluded.updated_at
        where s.value=$8 and s.value in ('retry1','retry2')`,
      [key,istTimestamp(at),visit.booking_id,visit.report_at,visit.created_by_name,visit.fo_name,visit.hub,visit.previous]);
    if (!claim.rowCount) return;
    let outcome = "sent";
    try {
      await send(message);
      sent++;
    } catch (error) {
      outcome = safeToRetry(error) && visit.previous !== "retry2" ? (visit.previous ? "retry2" : "retry1") : "failed";
      console.error({event:"fo_reminder_send_error", ticket:visit.booking_id, outcome});
    }
    await db.query(`update settings set value=$2,updated_at=$3 where key=$1 and value='sending'`,
      [key,outcome,istTimestamp(clock())]);
  }
  for (let i=0; i<rows.length; i+=4) await Promise.all(rows.slice(i,i+4).map(deliver));
  if (unresolved) console.warn({event:"fo_reminder_no_unique_ops_login",count:unresolved});
  if (sent) console.info({event:"fo_reminders_sent",count:sent});
}

let running = false;
let cleanedDay = "";
export async function foReminderTick() {
  if (running || process.env.NODE_ENV !== "production" || process.env.REPLIT_DEPLOYMENT !== "1") return;
  running = true;
  try {
    const backend = getSwitching();
    if (!backend || !process.env.AUTH_URL) throw new Error("Reminder configuration missing");
    await backend.whenReady();
    if (backend.state !== "postgres") throw new Error("Inventory database not active");
    await checkFoReminders(backend.pool,sendReminder,process.env.AUTH_URL);
    const day = istDate(new Date());
    if (cleanedDay !== day) {
      // Settings are also read by the UI. Bound the number of old claims.
      await backend.pool.query(`delete from settings s where s.updated_by='fo-reminders'
        and s.key like 'fo-no-report:%' and s.updated_at < $1
        and not exists (select 1 from qc_tracker q where $2 || q.booking_id=s.key and ${eligible})`,
        [istTimestamp(new Date(Date.now()-7*86_400_000)),prefix]);
      cleanedDay = day;
    }
  } catch {
    console.error({event:"fo_reminder_check_failed"});
  } finally { running = false; }
}
