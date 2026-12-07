/**
 * Reads a number setting from the environment, refusing typos instead of quietly turning them into NaN
 * (which `Number(env || default)` does). Unset or blank gives `fallback`; anything else must be a plain
 * finite number within [min, max] (and whole, if `whole`), or this throws an error naming the variable,
 * the bad value and what it expected.
 */
export function readEnvNumber(
  name: string,
  raw: string | undefined,
  fallback: number,
  opts: { min?: number; max?: number; whole?: boolean; what?: string } = {},
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const { min = 0, max = Infinity, whole = false, what = "number" } = opts;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) {
    const range = max === Infinity ? `${min} or more` : `from ${min} to ${max}`;
    throw new Error(
      `${name}=${JSON.stringify(raw)} is not a valid ${what}: expected ${whole ? "a whole number" : "a number"} ${range} ` +
        `(e.g. ${name}=${fallback}), or leave it unset for the default ${fallback}`,
    );
  }
  return n;
}
