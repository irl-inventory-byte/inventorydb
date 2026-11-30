import Link from "next/link";

type Params = Record<string, string | string[] | undefined>;

/**
 * Server-side paging for long tables. Only one page of rows is sent to the browser, instead of every row
 * (some tables had 1,000+ rows and made pages 5–7 MB). The page number lives in the address bar under
 * `param`, so each table on a page can have its own (e.g. ?dnpage=3) and every other filter is kept.
 */
export function pageOf<T>(rows: T[], raw: string | string[] | undefined, size: number) {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const asked = Number(Array.isArray(raw) ? raw[0] : raw);
  const page = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, pages) : 1;
  const start = (page - 1) * size;
  return { rows: rows.slice(start, start + size), page, pages, start, total: rows.length };
}

export default function Pager({
  path,
  params,
  param,
  page,
  pages,
  start,
  shown,
  total,
  anchor,
}: {
  path: string; // e.g. "/dashboard"
  params: Params; // the current search params, kept in every link
  param: string; // the search param that holds this table's page number
  page: number;
  pages: number;
  start: number; // index of the first row on this page
  shown: number; // rows on this page
  total: number;
  anchor?: string; // element id to jump back to after changing page
}) {
  if (pages <= 1) return null;
  const href = (p: number) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (k === param || v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [v]) q.append(k, one);
    }
    if (p > 1) q.set(param, String(p));
    const s = q.toString();
    return `${path}${s ? `?${s}` : ""}${anchor ? `#${anchor}` : ""}`;
  };
  const fmt = (n: number) => n.toLocaleString("en-IN");
  const linkStyle = { padding: "4px 10px", border: "1px solid var(--border, #cbd5e1)", borderRadius: 6, textDecoration: "none" };
  const off = { ...linkStyle, opacity: 0.4, pointerEvents: "none" as const };
  return (
    <nav aria-label="Pages" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: "10px 0", fontSize: "0.85rem" }}>
      <span>
        Showing {fmt(start + 1)}–{fmt(start + shown)} of {fmt(total)}
      </span>
      {page > 1 ? <Link href={href(1)} style={linkStyle} scroll={false}>« First</Link> : <span style={off}>« First</span>}
      {page > 1 ? <Link href={href(page - 1)} style={linkStyle} scroll={false}>‹ Previous</Link> : <span style={off}>‹ Previous</span>}
      <span>
        Page {page} of {pages}
      </span>
      {page < pages ? <Link href={href(page + 1)} style={linkStyle} scroll={false}>Next ›</Link> : <span style={off}>Next ›</span>}
      {page < pages ? <Link href={href(pages)} style={linkStyle} scroll={false}>Last »</Link> : <span style={off}>Last »</span>}
    </nav>
  );
}
