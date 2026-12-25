import { getStore } from './store';
import { currentTicket, expired, withBooking } from './qc-cycle';

let running = false;
export async function expireTickets() {
  if (running) return;
  running = true;
  try {
    const store = getStore();
    const now = Date.now();
    const due = (await store.list('qc_tracker')).filter(b => expired(b, now));
    // Re-read after taking locks so an intervening send or edit always wins.
    for (let i = 0; i < due.length; i += 30) {
      const ids = new Set(due.slice(i,i+30).map(b => b.booking_id).sort());
      const save = async () => {
        const rows = (await store.list('qc_tracker')).filter(b => ids.has(b.booking_id) && expired(b, now));
        if (rows.length) await store.upsert('qc_tracker', rows.map(b => currentTicket(b, now)));
      };
      await [...ids].reduceRight<() => Promise<void>>((next,id) => () => withBooking(id,next), save)();
    }
    if (due.length) console.info(JSON.stringify({event:'qc_expiry_checked',due:due.length}));
  } catch { console.error(JSON.stringify({event:'qc_expiry_failed'})); }
  finally { running = false; }
}
