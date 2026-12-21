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
