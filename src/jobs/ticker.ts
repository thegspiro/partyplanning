import type { FastifyBaseLogger } from 'fastify';

const DEFAULT_EVERY_MS = 30_000;

/** Looks whether something is due and does it. Must be safe to run twice, also at once. */
export type TickerTask = (now: Date) => Promise<void>;

export interface Ticker {
  start: () => void;
  /** Waits for the round that is running, if any. */
  stop: () => Promise<void>;
}

/**
 * Runs its tasks now and then every half minute. For work that depends on the time and on
 * settings that can still change, which a job queued in advance would not notice.
 */
export function createTicker({
  tasks,
  logger,
  everyMs = DEFAULT_EVERY_MS,
}: {
  /** By a name for the log. */
  tasks: Readonly<Record<string, TickerTask>>;
  logger: Pick<FastifyBaseLogger, 'error'>;
  everyMs?: number;
}): Ticker {
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  async function runTasks(): Promise<void> {
    for (const [task, run] of Object.entries(tasks)) {
      if (stopping) return;
      try {
        await run(new Date());
      } catch (err) {
        logger.error({ err, task }, 'a regular task failed and will be tried again');
      }
    }
  }

  function tick(): void {
    running = runTasks().finally(() => {
      if (!stopping) timer = setTimeout(tick, everyMs);
    });
  }

  return {
    start: tick,
    stop: async () => {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
  };
}
