import { expect, test, vi } from 'vitest';
import { createTicker } from '../../src/jobs/ticker.ts';

test('a failing task does not keep the others from running, and all run again', async () => {
  const logger = { error: vi.fn() };
  const works = vi.fn(() => Promise.resolve());
  const ticker = createTicker({
    tasks: { fails: () => Promise.reject(new Error('no')), works },
    logger,
    everyMs: 1,
  });
  ticker.start();
  await vi.waitFor(() => {
    expect(works.mock.calls.length).toBeGreaterThan(1);
  });
  await ticker.stop();
  const calls = works.mock.calls.length;
  expect(logger.error).toHaveBeenCalledWith(
    expect.objectContaining({ task: 'fails' }),
    expect.any(String),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(works.mock.calls.length).toBe(calls);
});
