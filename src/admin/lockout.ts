const FAILURES_PER_LOCK = 5;
const WINDOW_MS = 15 * 60_000;
const FIRST_LOCK_MS = 15 * 60_000;
const LONGEST_LOCK_MS = 4 * 60 * 60_000;

/**
 * Five failures within 15 minutes lock sign-in, first for 15 minutes and then twice as long each
 * time. Takes the failures oldest first.
 */
export function lockedUntil(failures: readonly Date[]): Date | null {
  let latest: Date | null = null;
  let locks = 0;
  let recent: Date[] = [];
  for (const failure of failures) {
    recent = recent.filter((earlier) => failure.getTime() - earlier.getTime() < WINDOW_MS);
    recent.push(failure);
    if (recent.length < FAILURES_PER_LOCK) continue;
    const until = new Date(
      failure.getTime() + Math.min(FIRST_LOCK_MS * 2 ** locks, LONGEST_LOCK_MS),
    );
    if (!latest || until > latest) latest = until;
    locks += 1;
    recent = [];
  }
  return latest;
}
