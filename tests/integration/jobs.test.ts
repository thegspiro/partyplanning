import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { cancelJobs, enqueueJob } from '../../src/jobs/queue.ts';
import { createJobRunner, type JobHandlers } from '../../src/jobs/runner.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { createTestDatabase, type TestDatabase } from './database.ts';

let database: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  database = await createTestDatabase();
  const connection = await mysql.createConnection(connectionOptions(database.config));
  await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
  await connection.end();
  pool = createPool(database.config);
});

afterAll(async () => {
  await pool.end();
  await database.drop();
});

beforeEach(() => pool.query('DELETE FROM jobs'));

const runner = (handlers: JobHandlers) =>
  createJobRunner({ pool, handlers, logger: pino({ level: 'silent' }) });

async function job(): Promise<RowDataPacket> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT *, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), run_at) AS due_in FROM jobs`,
  );
  if (rows.length !== 1 || !rows[0]) throw new Error(`expected one job, found ${rows.length}`);
  return rows[0];
}

const makeDue = () => pool.query('UPDATE jobs SET run_at = UTC_TIMESTAMP(3)');

test('runs a job once with its payload', async () => {
  const seen: unknown[] = [];
  const jobs = runner({
    greet: (payload) => {
      seen.push(payload);
      return Promise.resolve();
    },
  });
  await enqueueJob(pool, { type: 'greet', payload: { name: 'Zoë' }, maxAttempts: 5 });
  await jobs.runDue();
  await jobs.runDue();
  expect(seen).toEqual([{ name: 'Zoë' }]);
  expect(await job()).toMatchObject({ attempts: 1, last_error: null, locked_by: null });
  expect((await job())['done_at']).not.toBeNull();
});

test('a failed job waits longer each time, then stops and says it was the last try', async () => {
  const last: boolean[] = [];
  const jobs = runner({
    fail: (_payload, { isLastAttempt }) => {
      last.push(isLastAttempt);
      return Promise.reject(new Error('no luck'));
    },
  });
  await enqueueJob(pool, { type: 'fail', payload: {}, maxAttempts: 3 });

  await jobs.runDue();
  const first = await job();
  expect(first).toMatchObject({ attempts: 1, last_error: 'no luck', done_at: null });
  expect(first['due_in']).toBeGreaterThan(50);
  await jobs.runDue();
  expect(last).toHaveLength(1);

  await makeDue();
  await jobs.runDue();
  expect((await job())['due_in']).toBeGreaterThan(first['due_in'] as number);
  await makeDue();
  await jobs.runDue();
  await makeDue();
  await jobs.runDue();
  expect(last).toEqual([false, false, true]);
});

test('leaves jobs that this release has no handler for', async () => {
  await enqueueJob(pool, { type: 'from-a-newer-release', payload: {}, maxAttempts: 1 });
  await runner({ other: () => Promise.resolve() }).runDue();
  await runner({}).runDue();
  expect((await job())['attempts']).toBe(0);
});

test('two runners never run the same job', async () => {
  let runs = 0;
  const handlers: JobHandlers = {
    count: async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
  for (let number = 0; number < 6; number += 1) {
    await enqueueJob(pool, { type: 'count', payload: { number }, maxAttempts: 5 });
  }
  await Promise.all([runner(handlers).runDue(), runner(handlers).runDue()]);
  expect(runs).toBe(6);
});

test('a job whose runner died is picked up when its lock runs out', async () => {
  let runs = 0;
  const jobs = runner({
    again: () => {
      runs += 1;
      return Promise.resolve();
    },
  });
  await enqueueJob(pool, { type: 'again', payload: {}, maxAttempts: 5 });
  await pool.query(
    `UPDATE jobs SET attempts = 1, locked_by = 'gone', locked_until = UTC_TIMESTAMP(3) + INTERVAL 1 MINUTE`,
  );
  await jobs.runDue();
  expect(runs).toBe(0);
  await pool.query('UPDATE jobs SET locked_until = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND');
  await jobs.runDue();
  expect(runs).toBe(1);
});

test('cancelJobs cancels only the jobs with the same payload', async () => {
  const seen: unknown[] = [];
  const jobs = runner({
    see: (payload) => {
      seen.push(payload);
      return Promise.resolve();
    },
  });
  await enqueueJob(pool, { type: 'see', payload: { partyId: 1 }, maxAttempts: 5 });
  await enqueueJob(pool, { type: 'see', payload: { partyId: 2 }, maxAttempts: 5 });
  await cancelJobs(pool, 'see', { partyId: 1 });
  await jobs.runDue();
  expect(seen).toEqual([{ partyId: 2 }]);
});

test('start polls by itself, and stop waits for the running job', async () => {
  let finished = false;
  let started = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const jobs = createJobRunner({
    pool,
    logger: pino({ level: 'silent' }),
    pollMs: 10,
    handlers: {
      slow: async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 100));
        finished = true;
      },
    },
  });
  jobs.start();
  await enqueueJob(pool, { type: 'slow', payload: {}, maxAttempts: 5 });
  await running;
  await jobs.stop();
  expect(finished).toBe(true);
  expect((await job())['done_at']).not.toBeNull();
});
