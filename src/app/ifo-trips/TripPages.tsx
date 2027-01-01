import Link from 'next/link';
import t from './trip.module.css';

// Page only the history, never the dispatch counts, receipt queue or export.
const pageSize = 20;
export function historyPage<T>(items: T[], value: string) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const page = /^[1-9]\d{0,4}$/.test(value) ? Math.min(Number(value), pages) : 1;
  const start = (page - 1) * pageSize;
  return { page, pages, rows: items.slice(start, start + pageSize) };
}

export function TripPages({ page, pages, href }: { page: number; pages: number; href: (n: number) => string }) {
  if (pages === 1) return null;
  return <nav aria-label="Trip history pages" className={t.historyPages}>
    {page > 1 && <Link prefetch={false} className={t.light} href={href(page - 1)}>Previous</Link>}
    <span>Page {page} of {pages}</span>
    {page < pages && <Link prefetch={false} className={t.light} href={href(page + 1)}>Next</Link>}
  </nav>;
}
