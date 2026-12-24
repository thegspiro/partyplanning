import { expect, test } from 'vitest';
import { rateLimit } from '../../src/http/rate-limit.ts';

test('allows a number of uses per key, and starts again with the next window', () => {
  let time = 0;
  const limit = rateLimit(2, 1000, () => time);
  expect([limit.use('a'), limit.use('a'), limit.use('a'), limit.use('b')]).toEqual([
    true,
    true,
    false,
    true,
  ]);
  expect([limit.exceeded('a'), limit.exceeded('b')]).toEqual([true, false]);
  time = 1000;
  expect(limit.exceeded('a')).toBe(false);
  expect(limit.use('a')).toBe(true);
});
