import { describe, expect, test } from 'vitest';
import { lockedUntil } from '../../src/admin/lockout.ts';

const minute = 60_000;
const at = (...minutes: number[]) => minutes.map((value) => new Date(value * minute));

describe('lockedUntil', () => {
  test('does not lock before the fifth failure', () => {
    expect(lockedUntil(at(0, 1, 2, 3))).toBeNull();
  });

  test('locks for 15 minutes from the fifth failure', () => {
    expect(lockedUntil(at(0, 1, 2, 3, 4))).toEqual(new Date(19 * minute));
  });

  test('does not lock when five failures are spread over more than 15 minutes', () => {
    expect(lockedUntil(at(0, 1, 2, 3, 15))).toBeNull();
    expect(lockedUntil(at(0, 10, 20, 30, 40, 50, 60))).toBeNull();
  });

  test('counts any five failures within 15 minutes, not only the first ones', () => {
    expect(lockedUntil(at(0, 60, 61, 62, 63, 64))).toEqual(new Date(79 * minute));
  });

  test('keeps doubling when the next five failures come hours later', () => {
    expect(lockedUntil(at(0, 0, 0, 0, 0, 300, 300, 300, 300, 300))).toEqual(new Date(330 * minute));
  });

  test('doubles the lock after every further five failures', () => {
    expect(lockedUntil(at(0, 0, 0, 0, 0, 15, 15, 15, 15, 15))).toEqual(new Date(45 * minute));
  });

  test('caps the lock at four hours', () => {
    expect(lockedUntil(Array.from({ length: 50 }, () => new Date(0)))).toEqual(
      new Date(240 * minute),
    );
  });

  test('keeps an earlier, longer-running lock when more failures arrive during it', () => {
    expect(lockedUntil(at(0, 0, 0, 0, 0, 1, 1))).toEqual(new Date(15 * minute));
  });
});
