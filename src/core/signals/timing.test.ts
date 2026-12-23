import { describe, expect, it } from 'vitest';
import type { TimingParams, TimingSegment } from '../model/signal-defs';
import { snapPoints } from '../snap/points';
import { edgeMetrics } from '../measure/edges';
import { fullRange } from '../plot/viewport';
import { compileDerived } from './derived';
import { parseExpr } from '../expr/parse';
import { clampTransition, compileTiming, mergeEqual, spanAt, transitions, withState } from './timing';

const SEGMENTS: TimingSegment[] = [
  { t: 0, state: '0' },
  { t: 1, state: '1' },
  { t: 2, state: 'x' },
  { t: 3, state: 'z' },
  { t: 4, state: 'bus', label: 'A', value: 7 },
  { t: 5, state: 'bus', label: 'B' },
  { t: 6, state: '0' },
];
const make = (patch: Partial<TimingParams> = {}, delay = 0) =>
  compileTiming({ segments: SEGMENTS, end: 8, low: -1, high: 5, transition: 0, timing: { delay }, ...patch });

describe('numeric projection of a timing signal', () => {
  it('maps 0, 1 and cell values, and leaves X, Z and cells without a value undefined', () => {
    const s = make();
    expect([-0.5, 0, 0.5, 1, 2, 3.5, 4, 5, 6, 7.9, 8].map((t) => s.value(t))).toEqual([NaN, -1, -1, 5, NaN, NaN, 7, NaN, -1, -1, NaN]);
    expect([0, 1, 2, 3, 4, 5, 6, 8, 9].map((t) => s.left!(t))).toEqual([NaN, -1, 5, NaN, NaN, 7, NaN, -1, NaN]);
  });

  it('has a jump wherever the value changes, with both limits', () => {
    const { features } = make().features(-1, 9);
    expect(features.map((f) => [f.t, f.kind, f.left, f.right])).toEqual([
      [0, 'jump', NaN, -1], [1, 'jump', -1, 5], [2, 'jump', 5, NaN], [4, 'jump', NaN, 7], [5, 'jump', 7, NaN], [6, 'jump', NaN, -1], [8, 'jump', -1, NaN],
    ]);
  });

  it('respects the contract: right-continuous, limits equal to value/left, constant in between, any query window', () => {
    const s = make({}, 0.1);
    const all = s.features(-10, 10).features;
    for (const f of all) {
      expect(s.value(f.t)).toBe(f.right);
      expect(s.left!(f.t)).toBe(f.left);
    }
    for (let a = -1; a < 9; a += 0.37) for (const w of [0, 0.4, 3]) expect(s.features(a, a + w).features).toEqual(all.filter((f) => f.t >= a && f.t <= a + w));
    expect(s.features(all[1]!.t, all[1]!.t).features).toHaveLength(1);
    expect(s.features(-1, 9, 3)).toEqual({ features: all.slice(0, 3), truncated: true });
    expect(s.piecewiseConstant).toBe(true);
    expect(s.extent).toEqual([0.1, 8.1]);
    expect(fullRange(s)).toEqual([-1, 7]);
  });

  it('survives starts that fall together far from zero', () => {
    const s = make({ segments: [{ t: 0, state: '0' }, { t: 1e-12, state: '1' }, { t: 2e-12, state: 'x' }], end: 1 }, 1e6);
    expect(s.states!.map((x) => x.state)).toEqual(['x']);
    expect(s.states![0]!.index).toBe(2);
  });

  it('works in expressions and edge measurements', () => {
    const inputs = new Map([['a', make({ low: 0, high: 1 })], ['b', make({ segments: [{ t: 0, state: '1' }, { t: 1.5, state: '0' }], low: 0, high: 1 })]]);
    const expr = (text: string) => compileDerived({ root: parseExpr(text, () => null), logicHigh: 1, logicLow: 0, threshold: 0.5, resolution: null }, inputs);
    const and = expr('and(#{a}, #{b})');
    expect([0.5, 1.2, 1.7].map((t) => and.value(t))).toEqual([0, 1, 0]);
    expect(and.features(0.1, 1.9).features.map((f) => f.t)).toEqual([1, 1.5]);
    const twice = expr('2 * #{a}');
    expect([1.5, 2.5, 4.5].map((t) => twice.value(t))).toEqual([2, NaN, 14]);
    // Only a timing signal itself is drawn from its states.
    expect(expr('#{a}').states).toBeUndefined();
    expect(edgeMetrics(make(), 0, 8)!.rise!.count).toBe(1);
  });
});

describe('transitions', () => {
  it('are the visible ones: equal states run on, cells are always separate', () => {
    const states = make({ segments: [{ t: 0, state: 'x' }, { t: 1, state: 'x' }, { t: 2, state: 'bus' }, { t: 3, state: 'bus' }] }).states!;
    expect(transitions(states).map((e) => [e.t, e.index])).toEqual([[2, 2], [3, 3]]);
  });

  it('are snap targets even without defined values', () => {
    const p = snapPoints(make(), 0, 9, { edges: true, zeros: false, peaks: false, cycles: false }, 's');
    expect(p.map((x) => [x.t, x.label])).toEqual([[1, 'Rising edge'], [2, 'Transition'], [3, 'Transition'], [4, 'Transition'], [5, 'Transition'], [6, 'Transition']]);
  });
});

describe('editing helpers', () => {
  it('keeps a moved transition strictly between its neighbours', () => {
    const p = { segments: SEGMENTS, end: 8 };
    expect(clampTransition(p, 1, 1.4)).toBe(1.4);
    expect(clampTransition(p, 1, -5)).toBeCloseTo(0.002, 12);
    expect(clampTransition(p, 6, 99)).toBeCloseTo(7.997, 12);
  });

  it('merges equal neighbours except cells, and drops cell fields with the cell', () => {
    expect(mergeEqual([{ t: 0, state: '0' }, { t: 1, state: '0' }, { t: 2, state: 'bus' }, { t: 3, state: 'bus' }]).map((s) => s.t)).toEqual([0, 2, 3]);
    expect(withState({ t: 1, state: 'bus', label: 'A', value: 1, fill: '3', early: 0.1 }, 'z')).toEqual({ t: 1, state: 'z', early: 0.1 });
  });

  it('finds the span at a time', () => {
    const { states } = make();
    expect(spanAt(states!, 4)!.label).toBe('A');
    expect(spanAt(states!, -1)).toBeUndefined();
    expect(spanAt(states!, 8)).toBeUndefined();
  });
});
