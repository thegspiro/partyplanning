const FAILURES_PER_LOCK = 5;
const FIRST_LOCK_MS = 15 * 60_000;
const LONGEST_LOCK_MS = 4 * 60 * 60_000;

/** Every fifth failure locks sign-in, first for 15 minutes and then twice as long each time. */
export function lockedUntil(failures: readonly Date[]): Date | null {
  let latest: Date | null = null;
  for (let count = FAILURES_PER_LOCK; count <= failures.length; count += FAILURES_PER_LOCK) {
    const failure = failures[count - 1];
    if (!failure) break;
    const length = Math.min(FIRST_LOCK_MS * 2 ** (count / FAILURES_PER_LOCK - 1), LONGEST_LOCK_MS);
    const until = new Date(failure.getTime() + length);
    if (!latest || until > latest) latest = until;
  }
  return latest;
}
