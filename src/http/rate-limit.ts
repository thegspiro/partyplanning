export interface RateLimit {
  /** Counts one use and says whether it is within the limit. */
  use: (key: string) => boolean;
  /** Whether the limit is used up, without counting. */
  exceeded: (key: string) => boolean;
}

/** Allows a number of uses per key in each window. Kept in memory, for one app container. */
export function rateLimit(max: number, windowMs: number, now = Date.now): RateLimit {
  let windowStart = now();
  let uses = new Map<string, number>();

  function count(key: string): number {
    if (now() - windowStart >= windowMs) {
      windowStart = now();
      uses = new Map();
    }
    return uses.get(key) ?? 0;
  }
  return {
    use: (key) => {
      const next = count(key) + 1;
      uses.set(key, next);
      return next <= max;
    },
    exceeded: (key) => count(key) >= max,
  };
}
