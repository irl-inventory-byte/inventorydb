import type { Item } from './schema';
import { plainCode } from './scan';

export type MatchMode = 'exact' | 'partial';

export function inventoryQuery(value: string, choice?: string) {
  const typed = new Map<string, string>();
  for (const part of value.trim().split(/[,;\n]+/)) {
    const text = part.trim();
    if (!text) continue;
    const words = text.split(/\s+/);
    const codes = words.every(w => w.length >= 4 && /\d/.test(w)) ? words : [text];
    for (const code of codes) {
      const term = code.toLowerCase();
      if (!typed.has(term)) typed.set(term, code);
    }
  }
  const terms = [...typed.keys()];
  const mode: MatchMode = choice === 'partial' || choice === 'exact' ? choice :
    terms.length > 1 || /^ic-(?:d-?)?\d+$/i.test(terms[0] ?? '') ? 'exact' : 'partial';
  return { typed, terms, mode };
}

type SearchItem = Pick<Item, 'item_id' | 'prism_no' | 'brand' | 'model' | 'attributes'>;

/** Apply after permissions and other filters so unmatched codes reflect only visible items. */
export function searchInventory<T extends SearchItem>(items: T[], query: ReturnType<typeof inventoryQuery>) {
  const { terms, mode } = query;
  if (!terms.length) return { matches: items, notFound: [] as string[] };
  const found = new Set<string>();
  const wanted = new Set(terms.map(plainCode));
  const matches = items.filter(item => {
    const fields = [item.item_id, item.prism_no, item.brand, item.model];
    if (mode === 'exact') {
      // Compare whole fields, not the serialized JSON or fragments of an ID.
      const values: unknown[] = [...fields];
      if (item.attributes) {
        try {
          const attrs = JSON.parse(item.attributes);
          if (attrs && typeof attrs === 'object') {
            for (const [key, value] of Object.entries(attrs)) {
              if (/^(asset tag|serial( number| no\.?)?|imei[ _-]?[12]?)$/i.test(key.trim())) values.push(value);
            }
          }
        } catch { /* Legacy records may have plain text instead of JSON. */ }
      }
      let match = false;
      for (const value of values) {
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        const code = plainCode(String(value));
        if (wanted.has(code)) { found.add(code); match = true; }
      }
      return match;
    }
    const text = [...fields, item.attributes].map(v => (v ?? '').toLowerCase());
    const attributes = plainCode(item.attributes);
    let match = false;
    for (const term of terms) {
      if (text.some(v => v.includes(term)) || attributes.includes(plainCode(term))) {
        found.add(term);
        match = true;
      }
    }
    return match;
  });
  const notFound = terms.filter(term => !found.has(mode === 'exact' ? plainCode(term) : term));
  return { matches, notFound };
}
