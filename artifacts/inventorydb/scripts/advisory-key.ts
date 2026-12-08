// How the DB tests (and the hold watcher in save-waits.ts) find a single-bigint advisory key in pg_locks.
//
// pg_advisory_lock(key) / pg_advisory_xact_lock(key) with one bigint key shows in pg_locks as classid (the high
// 32 bits) and objid (the low 32 bits), with objsubid = 1. Matching objid alone, or classid = 0, only works while
// the key stays below 2^32 (and is not negative); putting the two halves back together finds any key. Two-int
// keys (pg_advisory_lock(a, b)) show with objsubid = 2 and are a separate key space: never matched here.

/**
 * SQL for the signed bigint key of a pg_locks row (`alias.` prefix optional), as it was taken. classid shifted
 * left 32 wraps around into the sign bit, so a negative key comes back negative.
 */
export function advisoryKeySql(alias = ""): string {
  const p = alias ? `${alias}.` : "";
  return `((${p}classid::bigint << 32) | ${p}objid::bigint)`;
}

/**
 * SQL condition: the pg_locks row (`alias.` prefix optional) is a single-bigint advisory key equal to `keySql`
 * (a bigint expression, e.g. "$1::bigint"). Granted or not, any database: add those conditions as needed.
 */
export function holdsAdvisoryKey(keySql: string, alias = ""): string {
  const p = alias ? `${alias}.` : "";
  return `(${p}locktype = 'advisory' and ${p}objsubid = 1 and ${advisoryKeySql(alias)} = ${keySql})`;
}
