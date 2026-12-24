import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseRetryAfter, retryAfterDelay } from '../retry-helper';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('parseRetryAfter', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1, 12, 0, 0));
  });

  it.each([
    ['0', 0],
    ['120', 120000],
    [' 5\t', 5000],
    ['Thu, 01 Jan 2026 12:00:30 GMT', 30000],
    ['Thursday, 01-Jan-26 12:00:30 GMT', 30000],
    ['Thu Jan  1 12:00:30 2026', 30000],
    ['Thu, 01 Jan 2026 11:59:00 GMT', 0],
  ])('should parse %p', (value, expected) => {
    expect(parseRetryAfter(value)).toBe(expected);
  });

  it.each([undefined, '', 'soon', '-5', '1.5', '1, 30', '2026-01-01T12:00:30Z', 'Thu, 32 Jan 2026 12:00:30 GMT'])(
    'should ignore %p', (value) => {
      expect(parseRetryAfter(value)).toBeUndefined();
    });
});

describe('retryAfterDelay', () => {
  const MAX_TIMER_MS = 2 ** 31 - 1;

  // The delays when Math.random() is 0 and 1
  it.each([
    ['add up to 10%', 1000, 20000, 1000, 1100],
    ['not exceed the maximum', 19500, 20000, 19500, 20000],
    ['be 90-100% of the maximum from there on', 20000, 20000, 20000, 18000],
    ['stay within what setTimeout supports', Infinity, Infinity, MAX_TIMER_MS, 0.9 * MAX_TIMER_MS],
  ])('should %s', (_, retryAfterMs, maxDelayMs, ...expected) => {
    [0, 1].forEach((random, i) => {
      jest.spyOn(Math, 'random').mockReturnValue(random);
      expect(retryAfterDelay(retryAfterMs, maxDelayMs)).toBeCloseTo(expected[i]);
    });
  });
});
