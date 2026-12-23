import { describe, expect, it } from 'vitest';
import { lastTwo } from './memo';

describe('lastTwo', () => {
  it('returns the values of the function and computes alternating times once', () => {
    let calls = 0;
    const f = lastTwo((t) => (calls++, t * t));
    expect([f(2), f(3), f(2), f(3), f(2)]).toEqual([4, 9, 4, 9, 4]);
    expect(calls).toBe(2);
    expect(f(4)).toBe(16);
    expect(f(3)).toBe(9);
  });

  it('does not remember a computation that was abandoned, and passes NaN through', () => {
    let fail = true;
    const f = lastTwo((t) => {
      if (fail) throw new Error('budget');
      return Number.isNaN(t) ? 7 : NaN;
    });
    expect(() => f(1)).toThrow();
    fail = false;
    expect(f(1)).toBeNaN();
    expect(f(NaN)).toBe(7);
  });
});
