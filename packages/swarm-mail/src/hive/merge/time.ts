/**
 * ISO 8601 comparison helpers used by the field merges.
 *
 * @module beads/merge/time
 */

/**
 * Check if t1 is after t2 (ISO 8601 strings)
 *
 * On parse errors or ties, prefers left (t1) for determinism.
 */
export function isTimeAfter(t1: string | undefined, t2: string | undefined): boolean {
  if (!t1) return false;
  if (!t2) return true;

  const time1 = new Date(t1).getTime();
  const time2 = new Date(t2).getTime();

  // Handle parse errors
  const err1 = Number.isNaN(time1);
  const err2 = Number.isNaN(time2);

  if (err1 && err2) return true; // Both invalid, prefer left
  if (err1) return false; // t1 invalid, t2 valid
  if (err2) return true; // t1 valid, t2 invalid

  // Both valid - compare. On tie, left wins for determinism
  return time1 >= time2;
}

/**
 * Return the later of two timestamps
 */
export function maxTime(
  t1: string | undefined,
  t2: string | undefined
): string | undefined {
  if (!t1 && !t2) return undefined;
  if (!t1) return t2;
  if (!t2) return t1;

  const time1 = new Date(t1).getTime();
  const time2 = new Date(t2).getTime();

  // Handle parse errors
  if (Number.isNaN(time1) && Number.isNaN(time2)) return t2;
  if (Number.isNaN(time1)) return t2;
  if (Number.isNaN(time2)) return t1;

  return time1 > time2 ? t1 : t2;
}
