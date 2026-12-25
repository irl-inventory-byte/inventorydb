import { istTimestamp } from './time';

// Keep the original settings key so existing last-check dates remain valid.
const key = 'hardware_friday_last_check';
const tracker = 'https://docs.google.com/spreadsheets/d/1jRR-QLjGKOS8mX_0S3iyTXvwHdODJJ86Zu1BN6B5yYc/edit?gid=0#gid=0';
const quantity = (s: string) => /^-?\d+(?:,\d{3})*(?:\.\d+)?$/.test(s) ? Number(s.replaceAll(',', '')) : NaN;

// The published server ticks every minute. Allow short retries after 14:00 IST.
export function hardwareStockSlot(now: Date, last?: string) {
  const stamp = istTimestamp(now);
  const day = stamp.slice(0, 10);
  if (last === day || stamp.slice(11, 15) !== '14:0') return null;
  const weekday = new Date(day + 'T00:00:00Z').getUTCDay();
  return weekday === 1 || weekday === 4 ? day : null; // Monday and Thursday
}

export function lowStock(rows: string[][]) {
  const alerts: string[][] = [];
  for (const row of rows) {
    const [serial, name, threshold, moq, stock] = row.map(s => s.trim());
    if (!name || !Number.isFinite(quantity(stock)) || !Number.isFinite(quantity(threshold))) continue;
    if (quantity(stock) < quantity(threshold)) {
      alerts.push([serial, name, threshold, stock, quantity(moq)>0 ? moq : 'Not set']);
    }
  }
  return alerts;
}

export function hardwareMessage(alerts: string[][], now: Date) {
  const when = now.toLocaleString('en-IN', {timeZone:'Asia/Kolkata', dateStyle:'medium', timeStyle:'short'});
  const total = alerts.reduce((sum,row)=>sum+quantity(row[4]),0);
  const out = alerts.filter(row => quantity(row[3]) === 0).length;
  const summary = `${alerts.length} hardware ${alerts.length === 1 ? 'item is' : 'items are'} below threshold, including ${out} that ${out === 1 ? 'is' : 'are'} out of stock. Please order the minimum order quantity (MOQ) shown for each item.`;
  const section = (text:string) => ({type:'section',text:{type:'mrkdwn',text}});
  return {
    channel:'C0D09MT4GJY', unfurl_links:false,
    text:`Hardware Inventory | Low Stock Alert: ${summary}`,
    blocks:[
      section(`*Hardware Inventory | Low Stock Alert*\n${when} IST\n\nHi <@U0C1DF0EU56>,\n${summary}`),
      {type:'table', rows:[['S.No.', 'Item Name', 'Threshold', 'Last Update (Qty)', 'MOQ'], ...alerts].map(row=>row.map(text=>({type:'raw_text', text:text.slice(0,500)||'—'})))},
      section(`*Items below threshold:* ${alerts.length}\n${Number.isFinite(total) ? `*Total quantity to order:* ${total.toLocaleString('en-IN')} units` : 'Please confirm any missing MOQ before ordering.'}\n<${tracker}|View Hardware Master Tracker>\n\ncc: <@U0BTUBJUWPL> <@U0AGP7UBJEL> <@U9Y0P66JY>`),
    ],
  };
}

let running = false;
let failures = 0;
let delivered: string | undefined;
export async function hardwareTick() {
  if (running || process.env.NODE_ENV !== 'production' || process.env.REPLIT_DEPLOYMENT !== '1') return;
  const now = new Date();
  const value = hardwareStockSlot(now);
  if (!value) return;
  running = true;
  let stage = 'settings';
  try {
    const {getStore} = await import('./store');
    const store = getStore();
    const previous = (await store.list('settings')).find(s=>s.key===key)?.value;
    if (!hardwareStockSlot(now, previous)) return;
    if (delivered !== value) {
      stage = 'sheet';
      const {readHardwareItems} = await import('./hardware-sheet');
      const {rows, failed} = await readHardwareItems();
      if (failed || !rows.length) throw new Error();
      const alerts = lowStock(rows);
      if (alerts.length) {
        stage = 'slack';
        const {ReplitConnectors} = await import('@replit/connectors-sdk');
        const client = new ReplitConnectors();
        const response = await client.proxy('slack','/chat.postMessage',{
          method:'POST',headers:{'Content-Type':'application/json; charset=utf-8'},body:JSON.stringify(hardwareMessage(alerts,now)),
        });
        if (!(await response.json()).ok) throw new Error();
      }
      delivered = value;
      console.log(JSON.stringify({event:'hardware_stock_checked',day:value,items:alerts.length}));
    }
    stage = 'save';
    await store.upsert('settings',[{key,value,updated_at:istTimestamp(now),updated_by:'slack-alerts',updated_by_name:'Slack alerts'}]);
    failures = 0;
  } catch {
    console.error(JSON.stringify({event:'hardware_stock_check_failed',stage,failures:++failures}));
  } finally { running = false; }
}
