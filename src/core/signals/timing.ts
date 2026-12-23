/**
 * Timing signals: a written sequence of states (0, 1, X, Z, bus cells). Lanes draw the states; everything
 * else (measurements, expressions, overlay traces) uses their numeric projection:
 *   0 → low, 1 → high, bus → the cell's value, X, Z and cells without a value → undefined (NaN).
 * Outside [first start, end] the signal is undefined.
 */

import type { TimingParams, TimingSegment } from '../model/signal-defs';
import { DEFAULT_MAX_FEATURES, type Feature, type FeatureQuery, type SignalEval, type StateSpan } from './types';

export function compileTiming(def: TimingParams & { timing: { delay: number } }): SignalEval {
  const { segments, low, high } = def;
  const { delay } = def.timing;
  const states: StateSpan[] = [];
  segments.forEach((s, index) => {
    const t0 = delay + s.t;
    const t1 = delay + (segments[index + 1]?.t ?? def.end);
    // Two starts can fall on the same number far from zero: the earlier segment has no length left.
    if (!(t1 > t0)) return;
    const { state, value, label, fill, early, late } = s;
    states.push({ t0, t1, state, index, ...(early ? { early } : {}), ...(late ? { late } : {}), ...(state === 'bus' ? { value, label, fill } : s.arrow ? { arrow: true } : {}) });
  });
  const n = states.length;
  if (n === 0) return { value: () => NaN, features: () => ({ features: [], truncated: false }) };
  const values = states.map((s) => (s.state === '0' ? low : s.state === '1' ? high : (s.value ?? NaN)));
  const start = states[0]!.t0;
  const end = states[n - 1]!.t1;

  const value = (t: number) => (t >= start && t < end ? values[spanIndex(states, t)]! : NaN);
  const left = (t: number) => {
    if (!(t > start && t <= end)) return NaN;
    const k = t === end ? n - 1 : spanIndex(states, t);
    return values[t === states[k]!.t0 ? k - 1 : k]!;
  };
  const features = (t0: number, t1: number, maxCount = DEFAULT_MAX_FEATURES): FeatureQuery => {
    const out: Feature[] = [];
    // Boundary k lies between spans k − 1 and k; boundaries 0 and n are the ends of the lane.
    for (let k = t0 <= start ? 0 : spanIndex(states, t0); k <= n; k++) {
      const t = k < n ? states[k]!.t0 : end;
      if (t > t1) break;
      const l = values[k - 1] ?? NaN;
      const r = values[k] ?? NaN;
      if (t < t0 || Object.is(l, r) || l === r) continue;
      if (out.length >= maxCount) return { features: out, truncated: true };
      out.push({ t, kind: 'jump', left: l, right: r });
    }
    return { features: out, truncated: false };
  };
  return { value, left, features, states, ...(def.transition > 0 ? { transition: def.transition } : {}), piecewiseConstant: true, extent: [start, end], scale: (end - start) / n };
}

/** Index of the last span that starts at or before t (0 when t is before all of them). */
export function spanIndex(states: readonly StateSpan[], t: number): number {
  let lo = 0;
  let hi = states.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (states[m]!.t0 <= t) lo = m;
    else hi = m - 1;
  }
  return lo;
}

/** The span at time t, if the lane is defined there. */
export function spanAt(states: readonly StateSpan[], t: number): StateSpan | undefined {
  const s = states[spanIndex(states, t)];
  return s && t >= s.t0 && t < s.t1 ? s : undefined;
}

/** Do two neighbouring segments show a transition? Equal states run on; two bus cells are always separate. */
export const changes = (a: { state: StateSpan['state'] }, b: { state: StateSpan['state'] }) => a.state !== b.state || a.state === 'bus';

/** Visible transitions; `index` is the segment that starts there. */
export function transitions(states: readonly StateSpan[]): Array<{ t: number; index: number; from: StateSpan['state']; to: StateSpan['state'] }> {
  const out: ReturnType<typeof transitions> = [];
  for (let k = 1; k < states.length; k++) {
    const a = states[k - 1]!;
    const b = states[k]!;
    if (changes(a, b)) out.push({ t: b.t0, index: b.index, from: a.state, to: b.state });
  }
  return out;
}

/** Name of a transition; like pairs (rising → rising) are preferred when snapping. */
export const transitionLabel = (e: { from: StateSpan['state']; to: StateSpan['state'] }) =>
  e.from === '0' && e.to === '1' ? 'Rising edge' : e.from === '1' && e.to === '0' ? 'Falling edge' : 'Transition';

// --- editing ------------------------------------------------------------------------

/** `t` kept between the neighbours of transition `index`, a thousandth of their distance away from them. */
export function clampTransition(p: Pick<TimingParams, 'segments' | 'end'>, index: number, t: number): number {
  const lo = p.segments[index - 1]?.t ?? -Infinity;
  const hi = p.segments[index + 1]?.t ?? p.end;
  const gap = Number.isFinite(lo) ? (hi - lo) * 1e-3 : 0;
  return Math.min(hi - gap, Math.max(lo + gap, t));
}

/** Segments without the starts that show no transition. */
export function mergeEqual(segments: readonly TimingSegment[]): TimingSegment[] {
  return segments.filter((s, i) => i === 0 || changes(segments[i - 1]!, s));
}

/** Segment with another state; text, value and colour belong to bus cells only, an edge arrow to levels. */
export function withState(s: TimingSegment, state: TimingSegment['state']): TimingSegment {
  const { arrow, ...cell } = s;
  if (state === 'bus') return { ...cell, state };
  const { label: _l, value: _v, fill: _f, ...rest } = cell;
  return { ...rest, state, ...(arrow && (state === '0' || state === '1') ? { arrow } : {}) };
}
