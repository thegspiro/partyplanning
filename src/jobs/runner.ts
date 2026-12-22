import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { jobQueue } from './queue.ts';

const DEFAULT_POLL_MS = 5000;

/** Runs one attempt. Throwing means it failed. Must be safe to run again after a crash. */
export type JobHandler = (payload: unknown, attempt: { isLastAttempt: boolean }) => Promise<void>;
/** Thrown by a handler to run its job again at a later time, without counting this attempt. */
export class PostponeJob extends Error {
  override name = 'PostponeJob';
  readonly until: Date;
  constructor(until: Date) {
    super(`Postponed until ${until.toISOString()}`);
    this.until = until;
  }
}
/** By job type. */
export type JobHandlers = Readonly<Record<string, JobHandler>>;

export interface JobRunnerOptions {
  pool: Pool;
  handlers: JobHandlers;
  logger: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  pollMs?: number;
}

export interface JobRunner {
  /** Checks for due jobs now and then every few seconds. */
  start: () => void;
  /** Waits for the job that is running, if any. */
  stop: () => Promise<void>;
  /** Runs every job that is due, one after another. */
  runDue: () => Promise<void>;
}

export function createJobRunner({
  pool,
  handlers,
  logger,
  pollMs = DEFAULT_POLL_MS,
}: JobRunnerOptions): JobRunner {
  const queue = jobQueue(pool);
  const types = Object.keys(handlers);
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  async function runDue(): Promise<void> {
    while (!stopping) {
      const job = await queue.claim(types);
      const handler = job && handlers[job.type];
      if (!job || !handler) return;
      const { id, type, attempts, maxAttempts } = job;
      const isLastAttempt = attempts >= maxAttempts;
      try {
        await handler(job.payload, { isLastAttempt });
      } catch (err) {
        if (err instanceof PostponeJob) {
          await queue.postpone(job, err.until);
          continue;
        }
        await queue.fail(job, err instanceof Error ? err.message : String(err));
        const details = { err, job: { id, type, attempts } };
        if (isLastAttempt) logger.error(details, 'job failed for the last time');
        else logger.warn(details, 'job failed and will be tried again');
        continue;
      }
      await queue.succeed(job);
      logger.info({ job: { id, type, attempts } }, 'job finished');
    }
  }

  function poll(): void {
    running = runDue()
      .catch((err: unknown) => {
        logger.error({ err }, 'could not check for jobs');
      })
      .finally(() => {
        if (!stopping) timer = setTimeout(poll, pollMs);
      });
  }

  return {
    start: poll,
    stop: async () => {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
    runDue,
  };
}
