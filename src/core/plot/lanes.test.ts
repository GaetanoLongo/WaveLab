import { describe, expect, it } from 'vitest';
import { figureToTikz } from '../export/tikz';
import { defaultGenerator } from '../model/defaults';
import type { LaneStyle } from '../model/project';
import { compileGenerator } from '../signals/generator';
import { compileTiming } from '../signals/timing';
import type { TimingSegment } from '../model/signal-defs';
import type { Feature, SignalEval } from '../signals/types';
import { activeLane, busCellText, cellLabel, fitCell, formatBusValue, laneItems, laneLevels, laneRuns, laneSetting, onWritten, type LaneDrawing, type LaneRun } from './lanes';
import { buildFigure, computeLayout, LIGHT_TECHNICAL, panelsForGroups, tToPx, yToPx, type FigureInput, type TraceInput } from './layout';
import { edgeMetrics } from '../measure/edges';
import { snapPoints } from '../snap/points';
import type { SceneItem, ScenePath, ScenePoly, SceneText } from './scene';

/** Step signal: value v[i] from t[i] on. */
function steps(t: number[], v: number[], end = t[t.length - 1]! + 1): SignalEval {
  const at = (x: number) => { let k = 0; while (k + 1 < t.length && t[k + 1]! <= x) k++; return v[k]!; };
  const all: Feature[] = t.slice(1).map((x, i) => ({ t: x, kind: 'jump', left: v[i]!, right: v[i + 1]! }));
  return {
    value: at, piecewiseConstant: true, extent: [t[0]!, end],
    features: (a, b, max = 1e5) => { const f = all.filter((x) => x.t >= a && x.t <= b); return { features: f.slice(0, max), truncated: f.length > max }; },
  };
}
const LOGIC: LaneStyle = { display: 'logic' };
const states = (r: LaneRun[]) => r.map((x) => x.state).join('');

describe('lane runs', () => {
  it('reads 0, 1 and undefined (X) with exact edge times', () => {
    const r = laneRuns(steps([0, 1, 2.5, 4], [0, 5, NaN, 0]), LOGIC, 2.5, 0, 5);
    expect(states(r)).toBe('01x0');
    expect(r.map((x) => x.t0)).toEqual([0, 1, 2.5, 4]);
    expect(r[3]!.t1).toBe(5);
  });

  it('merges steps that do not change the state, and starts inside a run', () => {
    expect(laneRuns(steps([0, 1, 2, 3], [0, 4, 5, 1]), LOGIC, 2.5, 0.5, 3.5)).toEqual([
      { t0: 0.5, t1: 1, state: '0' }, { t0: 1, t1: 3, state: '1' }, { t0: 3, t1: 3.5, state: '0' },
    ]);
  });

  it('finds where a sloped signal crosses the threshold', () => {
    const sine = compileGenerator(defaultGenerator('sine')); // 50 Hz, amplitude 1
    const r = laneRuns(sine, LOGIC, 0.5, 0, 0.02);
    expect(states(r)).toBe('010');
    expect(r[1]!.t0).toBeCloseTo(0.02 / 12, 12); // sin = 0.5 at 30°
    expect(r[1]!.t1).toBeCloseTo((0.02 * 5) / 12, 12);
  });

  it('gives bus cells their values and keeps undefined ones apart', () => {
    const r = laneRuns(steps([0, 1, 2, 3], [7, 7, NaN, 9]), { display: 'bus' }, 0, 0, 4);
    expect(r).toEqual([{ t0: 0, t1: 2, state: 'bus', value: 7 }, { t0: 2, t1: 3, state: 'x' }, { t0: 3, t1: 4, state: 'bus', value: 9 }]);
  });

  it('reports too many changes as one dense run', () => {
    const n = 30_000;
    const s = steps(Array.from({ length: n }, (_, i) => i), Array.from({ length: n }, (_, i) => i % 2));
    expect(laneRuns(s, LOGIC, 0.5, 0, n)).toEqual([{ t0: 0, t1: n, state: 'dense' }]);
  });
});

describe('undefined (NaN) stretches in the existing tools', () => {
  // 0 → 5 at 1 s, undefined from 2 s to 3 s, 5 until 4 s, then 0.
  const s = steps([0, 1, 2, 3, 4], [0, 5, NaN, 5, 0]);

  it('snapping offers only the edges with two defined sides', () => {
    expect(snapPoints(s, 0, 5, { edges: true, zeros: false, peaks: false, cycles: false }, 's').map((p) => p.t)).toEqual([1, 4]);
  });

  it('edge measurements use the defined parts and give finite levels', () => {
    const m = edgeMetrics(s, 0, 5)!;
    expect(m.base).toBeCloseTo(0, 9);
    expect(m.top).toBeCloseTo(5, 9);
    expect(m.rise).toEqual({ value: 0, count: 1 });
  });
});

describe('lane levels', () => {
  it('uses the middle of the range, a given threshold, or the sign of a constant', () => {
    expect(laneLevels(steps([0, 1], [0, 12]), LOGIC)).toEqual({ lo: 0, hi: 12, threshold: 6 });
    expect(laneLevels(steps([0, 1], [0, 12]), { ...LOGIC, threshold: 2 }).threshold).toBe(2);
    for (const [v, state] of [[0, '0'], [5, '1'], [-5, '0']] as const) {
      const s = steps([0], [v]);
      const l = laneLevels(s, LOGIC);
      expect(l.hi).toBeGreaterThan(l.lo);
      expect(states(laneRuns(s, LOGIC, l.threshold, 0, 1))).toBe(state);
    }
  });

  it('applies lanes only in stacked mode, and bus lanes only to stepped signals', () => {
    const sine = compileGenerator(defaultGenerator('sine'));
    const lanes = { a: { display: 'bus' as const }, b: LOGIC, c: { display: 'analog' as const } };
    expect(activeLane({ mode: 'stacked', lanes }, 'a', steps([0], [1]))).toBe(lanes.a);
    expect(activeLane({ mode: 'stacked', lanes }, 'a', sine)).toBeUndefined();
    expect(activeLane({ mode: 'stacked', lanes }, 'b', sine)).toBe(LOGIC);
    expect(activeLane({ mode: 'stacked', lanes }, 'c', sine)).toBeUndefined();
    expect(activeLane({ mode: 'overlay', lanes }, 'b', sine)).toBeUndefined();
  });
});

describe('bus cell texts', () => {
  it('formats values', () => {
    expect(formatBusValue(220, 'hex')).toBe('0xDC');
    expect(formatBusValue(5, 'bin')).toBe('0b101');
    expect(formatBusValue(-31, 'hex')).toBe('−0x1F');
    expect(formatBusValue(2.5, 'hex')).toBe('2.5');
    expect(formatBusValue(0.1 + 0.2, undefined)).toBe('0.3');
    expect(formatBusValue(-3, 'dec')).toBe('−3');
    expect(formatBusValue(0.0033, 'si', 'V')).toBe('3.3 mV');
  });

  it('shortens with an ellipsis and hides below about 1.5 characters', () => {
    const ch = 10 * 0.58;
    expect(fitCell('0xABCD', 6 * ch, 10)).toBe('0xABCD');
    expect(fitCell('0xABCD', 4 * ch + 0.1, 10)).toBe('0xA…');
    expect(fitCell('0xABCD', 1.4 * ch, 10)).toBe('');
  });

  it('drops digits before cutting a unit off', () => {
    const ch = 10 * 0.58;
    expect(busCellText(0.94573, 'si', 'V', 9 * ch, 10)).toBe('945.7 mV');
    expect(busCellText(0.94573, 'si', 'V', 6 * ch + 0.1, 10)).toBe('946 mV');
  });
});

const draw = (runs: LaneRun[], lane: LaneStyle = LOGIC, over: Partial<LaneDrawing> = {}) =>
  laneItems(runs, lane, {
    x: (t) => t, left: 0, right: 100, top: 10, bottom: 30, color: '#111111', lineWidth: 1.5, dash: 'solid', fontSize: 11,
    text: '#222222', hatch: '#333333', fill: '#ffffb4', unit: '', clipId: 'c', dataId: 's', ...over,
  });

describe('lane drawing', () => {
  it('centres each logic edge on its exact time, 2 px wide', () => {
    const [p] = draw([{ t0: 0, t1: 40, state: '0' }, { t0: 40, t1: 100, state: '1' }]) as ScenePath[];
    expect(p!.polylines).toEqual([[-20, 30, 39, 30, 41, 10, 120, 10]]);
  });

  it('caps the transition at 40 % of the shorter neighbour', () => {
    const [p] = draw([{ t0: 0, t1: 40, state: '0' }, { t0: 40, t1: 42, state: '1' }, { t0: 42, t1: 100, state: '0' }]) as ScenePath[];
    const x = p!.polylines[0]!.filter((_, i) => i % 2 === 0);
    expect(x[2]! - x[1]!).toBeCloseTo(0.8, 9);
    for (let i = 1; i < x.length; i++) expect(x[i]!).toBeGreaterThanOrEqual(x[i - 1]!);
  });

  it('draws bus cells as hexagons with centred text, and X cells hatched without text', () => {
    const items = draw([{ t0: 0, t1: 30, state: 'x' }, { t0: 30, t1: 70, state: 'bus', value: 171 }, { t0: 70, t1: 100, state: 'bus', value: 1 }], { display: 'bus', busFormat: 'hex' });
    const cells = items.filter((i): i is ScenePoly => i.type === 'poly');
    expect(cells).toHaveLength(2);
    expect(cells[0]!.points).toEqual([33, 30, 30, 20, 33, 10, 67, 10, 70, 20, 67, 30]);
    const texts = items.filter((i): i is SceneText => i.type === 'text');
    expect(texts.map((t) => [t.text, t.x, t.y])).toEqual([['0xAB', 50, 20], ['0x1', 86.5, 20]]);
    const hatch = items.find((i): i is ScenePath => i.type === 'path' && i.stroke === '#333333')!;
    expect(hatch.polylines.length).toBeGreaterThan(3);
    expect(Math.max(...hatch.polylines.flatMap((q) => [q[0]!, q[2]!]))).toBeLessThanOrEqual(30);
  });

  it('puts arrows on the chosen edges, unless they are too close together', () => {
    const clk = (T: number) => Array.from({ length: 6 }, (_, i): LaneRun => ({ t0: i * T, t1: (i + 1) * T, state: i % 2 ? '1' : '0' }));
    const tips = (T: number, arrows?: 'rise' | 'fall') => draw(clk(T), { ...LOGIC, ...(arrows ? { arrows } : {}) }).filter((i): i is ScenePoly => i.type === 'poly').map((p) => p.points.slice(0, 2));
    expect(tips(15, 'rise')).toEqual([[15, 15.5], [45, 15.5], [75, 15.5]]);
    expect(tips(15, 'fall')).toEqual([[30, 24.5], [60, 24.5]]);
    expect(tips(15)).toEqual([]);
    expect(tips(6, 'rise')).toEqual([]);
  });

  it('merges only the part that is too dense to read', () => {
    const burst = Array.from({ length: 40 }, (_, i): LaneRun => ({ t0: 50 + i * 0.5, t1: 50.5 + i * 0.5, state: i % 2 ? '1' : '0' }));
    const items = draw([{ t0: 0, t1: 50, state: '1' }, ...burst, { t0: 70, t1: 100, state: '1' }]);
    const band = items.filter((i): i is ScenePoly => i.type === 'poly');
    expect(band.map((b) => b.points)).toEqual([[50, 30, 50, 10, 70, 10, 70, 30]]);
  });
});

describe('lanes of timing signals', () => {
  const timing = (segments: TimingSegment[], end: number, delay = 0) => compileTiming({ segments, end, low: 0, high: 1, transition: 0, timing: { delay } });
  const s = timing([{ t: 0, state: '0' }, { t: 1, state: 'z' }, { t: 2, state: 'x' }, { t: 3, state: 'bus', label: 'A', fill: '4' }, { t: 4, state: 'bus', value: 5 }], 5);

  it('are lanes by default in stacked mode, and an entry overrides that, "analog" included', () => {
    const levels = timing([{ t: 0, state: '1' }], 1);
    expect(activeLane({ mode: 'stacked' }, 'a', levels)).toEqual({ display: 'logic' });
    expect(activeLane({ mode: 'stacked' }, 'a', s)).toEqual({ display: 'bus' });
    expect(activeLane({ mode: 'overlay' }, 'a', s)).toBeUndefined();
    expect(activeLane({ mode: 'stacked', lanes: { a: { display: 'analog' } } }, 'a', s)).toBeUndefined();
    expect(laneSetting({ lanes: { a: { display: 'logic', arrows: 'rise' } } }, 'a', s)).toEqual({ display: 'logic', arrows: 'rise' });
    expect(laneSetting({}, 'a', steps([0], [1]))).toBeUndefined();
  });

  it('draw the written states, not the numbers', () => {
    expect(laneRuns(s, LOGIC, 0.5, 0, 5)).toEqual([
      { t0: 0, t1: 1, state: '0' }, { t0: 1, t1: 2, state: 'z' }, { t0: 2, t1: 3, state: 'x' }, { t0: 3, t1: 4, state: 'bus', label: 'A', fill: '4' }, { t0: 4, t1: 5, state: 'bus', value: 5 },
    ]);
    expect(states(laneRuns(s, LOGIC, 0.5, 0, 5))).toBe(states(laneRuns(s, { display: 'bus' }, 0.5, 0, 5)));
  });

  it('are empty outside their time span, also when it is out of view', () => {
    expect(laneRuns(timing([{ t: 0, state: '1' }, { t: 1, state: '1' }], 2, 1), LOGIC, 0.5, 0, 5).map((r) => [r.t0, r.t1, r.state])).toEqual([[0, 1, 'none'], [1, 3, '1'], [3, 5, 'none']]);
    expect(laneRuns(s, LOGIC, 0.5, 6, 7)).toEqual([]);
    expect(laneRuns(s, LOGIC, 0.5, -2, 0)).toEqual([]);
  });

  it('draw Z on the centre line, running into the point of a cell', () => {
    const items = draw([{ t0: 0, t1: 40, state: '1' }, { t0: 40, t1: 70, state: 'z' }, { t0: 70, t1: 100, state: 'bus' }]) as ScenePath[];
    const wave = items.filter((i) => i.type === 'path').pop()!;
    expect(wave.polylines).toEqual([[-20, 10, 39, 10, 41, 20, 67, 20]]);
    const cell = items.find((i) => (i as SceneItem).type === 'poly') as unknown as ScenePoly;
    expect(cell.points.slice(0, 6)).toEqual([73, 30, 67, 20, 73, 10]);
  });

  it('use the text and the fill of the cell, and no text when it has neither text nor value', () => {
    const items = draw([{ t0: 0, t1: 30, state: 'bus', label: 'D_{0}', value: 3, fill: '3' }, { t0: 30, t1: 60, state: 'bus' }, { t0: 60, t1: 100, state: 'bus', value: 3 }], { display: 'bus' }, { fill: '#ffffff', cellFill: (f) => `fill ${f}` });
    expect(items.filter((i): i is SceneText => i.type === 'text').map((t) => t.text)).toEqual(['D_{0}', '3']);
    expect(items.filter((i): i is ScenePoly => i.type === 'poly').map((c) => c.fill)).toEqual(['fill 3', '#ffffff', '#ffffff']);
  });

  it('leave a cell open where the lane begins and ends', () => {
    const items = draw([{ t0: 0, t1: 20, state: 'none' }, { t0: 20, t1: 80, state: 'bus' }, { t0: 80, t1: 100, state: 'none' }]) as ScenePath[];
    const outline = items.filter((i) => i.type === 'path').flatMap((i) => i.polylines);
    expect(outline).toEqual([[20, 10, 80, 10], [80, 30, 20, 30]]);
  });

  it('put arrows on 0 → 1 and 1 → 0 only', () => {
    const items = draw([{ t0: 0, t1: 20, state: 'z' }, { t0: 20, t1: 40, state: '1' }, { t0: 40, t1: 60, state: '0' }, { t0: 60, t1: 100, state: '1' }], { ...LOGIC, arrows: 'rise' });
    expect(items.filter((i): i is ScenePoly => i.type === 'poly').map((i) => i.points[0])).toEqual([60]);
  });

  it('put an arrow on a single edge, also on the first one of the lane and on edges from X or a cell', () => {
    const heads = (runs: LaneRun[], lane = LOGIC) => draw(runs, lane).filter((i): i is ScenePoly => i.type === 'poly' && i.points.length === 6).map((i) => [i.points[0], i.points[1]! < i.points[3]! ? 'up' : 'down']);
    expect(heads([{ t0: 0, t1: 30, state: '1', arrow: true }, { t0: 30, t1: 60, state: '0', arrow: true }, { t0: 60, t1: 100, state: '1' }])).toEqual([[0, 'up'], [30, 'down']]);
    expect(heads([{ t0: 0, t1: 30, state: 'none' }, { t0: 30, t1: 60, state: '0', arrow: true }, { t0: 60, t1: 100, state: '1', arrow: true }], { ...LOGIC, arrows: 'rise' })).toEqual([[30, 'down'], [60, 'up']]);
    // Too close to the next edge to be read.
    expect(heads([{ t0: 0, t1: 30, state: '0' }, { t0: 30, t1: 34, state: '1', arrow: true }, { t0: 34, t1: 100, state: '0' }])).toEqual([]);
    const s = timing([{ t: 0, state: '0' }, { t: 2, state: '1', arrow: true }], 4);
    expect(laneRuns(s, LOGIC, 0.5, 1, 4).map((r) => !!r.arrow)).toEqual([false, true]);
    // The edge is out of view.
    expect(laneRuns(s, LOGIC, 0.5, 3, 4).map((r) => !!r.arrow)).toEqual([false]);
  });

  it('cut a long text without cutting its markup', () => {
    expect(cellLabel('D_{0}', 100, 11)).toBe('D_{0}');
    const cut = cellLabel('address_{long} value', 40, 11);
    expect(cut).toMatch(/…$/);
    expect(cut).not.toMatch(/(^|[^\\])[_{}]/);
  });

  it('are hit on the drawn row, or anywhere in a cell', () => {
    const at = (t: number, dy: number) => onWritten(s, t, dy, 20, 4);
    expect([at(0.5, 0), at(0.5, 10), at(1.5, 10), at(1.5, 0), at(2.5, 10), at(3.5, 15), at(6, 0)]).toEqual([true, false, true, false, true, true, false]);
  });
});

const trace = (id: string, signal: SignalEval, lane?: LaneStyle): TraceInput => ({ id, name: id, signal, color: '#0072B2', lineWidth: 1.6, dash: 'solid', unit: 'V', lane });
const figure = (groups: Array<{ id: string; name?: string; share?: boolean; traces: TraceInput[] }>, over: Partial<FigureInput> = {}): FigureInput => ({
  width: 800, height: 500, panels: panelsForGroups('stacked', groups, { 'stack-g': [0, 99] }), xRange: [0, 5], xTitle: 'Time', showLegend: true, theme: LIGHT_TECHNICAL, ...over,
});
const gate = steps([0, 1, 2, 3], [0, 5, NaN, 5]);
const sine = compileGenerator(defaultGenerator('sine'));

describe('uncertainty windows and transition time', () => {
  const timing = (segments: TimingSegment[], end: number, delay = 0) => compileTiming({ segments, end, low: 0, high: 1, transition: 0, timing: { delay } });
  const at = (r: LaneRun[]) => r.map((x) => [x.state, x.t0, x.t1]);
  const two = (early: number, late: number, state: '1' | 'bus' = '1') => timing([{ t: 0, state: '0' }, { t: 2, state, early, late }, { t: 4, state: '0' }], 6, 0);

  it('hatch the time in which the transition may happen', () => {
    expect(at(laneRuns(two(0.5, 1), LOGIC, 0.5, 0, 6))).toEqual([['0', 0, 1.5], ['x', 1.5, 3], ['1', 3, 4], ['0', 4, 6]]);
    expect(at(laneRuns(two(0, 1, 'bus'), LOGIC, 0.5, 0, 6))).toEqual([['0', 0, 2], ['x', 2, 3], ['bus', 3, 4], ['0', 4, 6]]);
  });

  it('reach at most to the neighbouring transitions, and join where they overlap or touch X', () => {
    expect(at(laneRuns(two(9, 9), LOGIC, 0.5, 0, 6))).toEqual([['x', 0, 4], ['0', 4, 6]]);
    const both = timing([{ t: 0, state: '0' }, { t: 2, state: '1', late: 1.5 }, { t: 4, state: '0', early: 1 }, { t: 5, state: 'x', early: 0.2 }], 6, 0);
    expect(at(laneRuns(both, LOGIC, 0.5, 0, 6)).map(([s, a, b]) => [s, a, Number((b as number).toFixed(9))])).toEqual([['0', 0, 2], ['x', 2, 4], ['0', 4, 4.8], ['x', 4.8, 6]]);
  });

  it('look the same whatever the view cuts off', () => {
    for (const [a, b] of [[1.7, 2.5], [2.9, 3.5], [0, 1.6]] as const) {
      const all = laneRuns(two(0.5, 1), LOGIC, 0.5, 0, 6);
      const want = all.filter((r) => r.t1 > a && r.t0 < b).map((r) => [r.state, Math.max(a, r.t0), Math.min(b, r.t1)]);
      expect(at(laneRuns(two(0.5, 1), LOGIC, 0.5, a, b))).toEqual(want);
    }
  });

  it('are left out where equal states run on, and random ones always cover the lane without gaps', () => {
    expect(at(laneRuns(timing([{ t: 0, state: '1' }, { t: 2, state: '1', early: 1, late: 1 }], 6, 0), LOGIC, 0.5, 0, 6))).toEqual([['1', 0, 6]]);
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 400; n++) {
      let t = 0;
      const segs: TimingSegment[] = [];
      for (let i = 0; i < 8; i++) segs.push({ t: (t += 0.05 + rnd()), state: (['0', '1', 'x', 'z', 'bus'] as const)[Math.floor(rnd() * 5)]!, ...(rnd() < 0.6 ? { early: rnd() * 2 } : {}), ...(rnd() < 0.6 ? { late: rnd() * 2 } : {}) });
      const s = timing(segs, t + 1, 0);
      const r = laneRuns(s, LOGIC, 0.5, 0, 12);
      expect(r[0]!.t0).toBe(0);
      expect(r[r.length - 1]!.t1).toBe(12);
      r.forEach((x, i) => {
        expect(x.t1).toBeGreaterThan(x.t0);
        if (i) expect(x.t0).toBe(r[i - 1]!.t1);
      });
    }
  });

  it('an arrow stays at the nominal time', () => {
    const s = timing([{ t: 0, state: '0' }, { t: 2, state: '1', early: 0.5, late: 1 }], 6, 0);
    const tip = (lane: LaneStyle) => draw(laneRuns(s, LOGIC, 0.5, 0, 6), lane, { x: (t) => 10 * t }).filter((i) => i.type === 'poly' && i.points.length === 6).map((i) => (i as { points: number[] }).points[0]);
    expect(tip({ ...LOGIC, arrows: 'rise' })).toEqual([20]);
    expect(tip(LOGIC)).toEqual([]);
  });

  it('a transition time sets the slope, up to 40 % of the shorter neighbour, also zoomed in far', () => {
    const s = timing([{ t: 0, state: '0' }, { t: 2, state: '1' }], 6, 0);
    const line = (tr: number, t0: number, t1: number) => {
      const signal = { ...s, transition: tr };
      const x = (t: number) => ((t - t0) / (t1 - t0)) * 100;
      const p = draw(laneRuns(signal, LOGIC, 0.5, t0, t1), LOGIC, { x, transition: tr, left: 0, right: 100 }).find((i) => i.type === 'path') as { polylines: number[][] };
      return p.polylines[0]!;
    };
    // Start and end of the slope, in px of a 10 s view.
    const slope = (p: number[]) => [p[2]!, p[4]!].map((v) => Number(v.toFixed(6)));
    expect(slope(line(0.4, 0, 10))).toEqual([18, 22]);
    expect(slope(line(5, 0, 10))).toEqual([16, 24]);
    // Inside the slope: one straight piece, cut near the view.
    const inside = line(0.4, 1.9999, 2.0001);
    expect(inside.every((v, i) => i % 2 === 1 || (v >= -20 && v <= 120))).toBe(true);
    expect(inside).toHaveLength(4);
  });
});

describe('figures with lanes', () => {
  it('gives lanes a fixed height and the rest to the ordinary panels, filling the figure', () => {
    const l = computeLayout(figure([{ id: 'x', traces: [trace('a', sine), trace('g', gate, LOGIC), trace('h', gate, LOGIC), trace('b', sine)] }]));
    const [a, g, h, b] = l.panels;
    expect(g!.h).toBeCloseTo(26.4, 9);
    expect(h!.h).toBeCloseTo(26.4, 9);
    expect(a!.h).toBeCloseTo(b!.h, 9);
    expect(h!.y - g!.y - g!.h).toBeCloseTo(4, 9);
    expect(b!.y + b!.h).toBeCloseTo(500 - 46, 9);
    // Levels of the signal land on the drawn rows, whatever manual range was set before.
    expect(yToPx(g!, 5)).toBeCloseTo(g!.lane!.top, 9);
    expect(yToPx(g!, 0)).toBeCloseTo(g!.lane!.bottom, 9);
  });

  it('leaves figures without lanes as they were', () => {
    const l = computeLayout(figure([{ id: 'x', traces: [trace('a', sine), trace('b', sine)] }]));
    expect(l.plotX).toBe(76);
    expect(l.panels.every((p) => !p.lane && Math.abs(p.h - (500 - 12 - 46 - 14) / 2) < 1e-9)).toBe(true);
  });

  it('keeps every panel inside a figure that is too low', () => {
    const l = computeLayout(figure([{ id: 'x', traces: [trace('a', sine), ...Array.from({ length: 12 }, (_, i) => trace(`g${i}`, gate, LOGIC))] }], { height: 260 }));
    const last = l.panels[l.panels.length - 1]!;
    expect(last.y + last.h).toBeLessThanOrEqual(260 - 46 + 1e-6);
    for (const p of l.panels) expect(p.h).toBeGreaterThan(0);
  });

  it('writes the name in the margin, no vertical axis, and widens the margin for long names', () => {
    const t = { ...trace('g', gate, LOGIC), name: 'BOOTLOADER_{READY}' };
    const { scene, layout } = buildFigure(figure([{ id: 'x', traces: [t] }]));
    const name = scene.items.find((i): i is SceneText => i.type === 'text' && i.text === t.name)!;
    expect(name.anchor).toBe('end');
    expect(name.x).toBeLessThan(layout.plotX);
    expect(layout.plotX).toBeGreaterThan(76);
    // Only the time ticks and their title remain besides the name.
    const texts = scene.items.filter((i): i is SceneText => i.type === 'text');
    expect(texts.filter((i) => i.x < layout.plotX - 1)).toEqual([name]);
    // The time labels follow the lane instead of sitting at the bottom of the figure.
    expect(texts.find((i) => i.text.startsWith('Time'))!.y).toBeLessThan(120);
  });

  it('splits a shared group into lanes with a bracket, its ordinary traces staying together', () => {
    const input = figure([{ id: 'grp', name: 'Bridge', share: true, traces: [trace('a', sine), trace('g', gate, LOGIC), trace('b', sine)] }]);
    expect(input.panels.map((p) => [p.id, p.traces.map((t) => t.id).join('+')])).toEqual([['group-grp', 'a+b'], ['stack-g', 'g']]);
    const { scene, layout } = buildFigure(input);
    expect(layout.bracketW).toBeGreaterThan(0);
    const label = scene.items.filter((i): i is SceneText => i.type === 'text' && i.text === 'Bridge');
    expect(label).toHaveLength(1);
    expect(label[0]!.x).toBeLessThan(layout.bracketW);
  });

  it('makes room for annotations above and below a lane', () => {
    const dim = { id: 'n', kind: 'dim-t' as const, on: 'g', t0: 1, t1: 2, y0: 6.25, y1: 6.25, text: '0x48', color: '#1c2330' };
    const of = (annotations: FigureInput['annotations']) => computeLayout(figure([{ id: 'x', traces: [trace('a', sine), trace('g', gate, LOGIC)] }], { annotations })).panels[1]!;
    const p = of([dim]);
    expect(p.h).toBeGreaterThan(of([]).h + 10);
    expect(yToPx(p, 6.25) - 12 - 4).toBeGreaterThanOrEqual(p.y - 1);
    expect(p.lane!.bottom - p.lane!.top).toBeCloseTo(of([]).lane!.bottom - of([]).lane!.top, 9);
    expect(yToPx(of([{ ...dim, y0: -3, y1: -3 }]), -3)).toBeLessThan(p.y + 100);
  });

  it('leaves empty rows above a lane, and shrinks them with the lanes in a low figure', () => {
    const of = (space: number, height = 500) => computeLayout(figure([{ id: 'x', traces: [trace('g', gate, LOGIC), trace('h', gate, { ...LOGIC, space })] }], { height })).panels;
    expect(of(2)[1]!.y - of(0)[1]!.y).toBeCloseTo(2 * (26.4 + 4), 9);
    const low = of(50, 200)[1]!;
    expect(low.y + low.h).toBeLessThanOrEqual(200 - 46 + 1e-6);
  });

  it('draws the cycle grid: dotted lines through the lanes and their gaps, numbers and captions in their own bands', () => {
    const cycles = { period: 0.5, origin: 0, head: { text: 'f_{clk}', tick: 0 }, foot: { tock: 5, every: 2 } };
    const input = figure([{ id: 'x', traces: [trace('g', gate, LOGIC), trace('h', gate, { ...LOGIC, space: 1 })] }], { cycles });
    const { scene, layout } = buildFigure(input);
    const plain = computeLayout({ ...input, cycles: undefined });
    const [g, h] = layout.panels;
    expect(g!.y).toBeGreaterThan(plain.panels[0]!.y + 30);
    const dotted = scene.items.filter((i) => i.type === 'line' && i.dash === 'dotted') as Array<Extract<SceneItem, { type: 'line' }>>;
    expect(dotted).toHaveLength(22);
    expect(dotted[11]!.y1).toBeCloseTo(g!.y + g!.h, 9);
    expect(dotted[11]!.y2).toBeCloseTo(h!.y + h!.h, 9);
    const texts = scene.items.filter((i): i is SceneText => i.type === 'text');
    const above = texts.filter((t) => t.y < g!.y);
    expect(above.map((t) => t.text)).toEqual(['f_{clk}', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    const foot = texts.filter((t) => t.y > h!.y + h!.h && t.baseline === 'middle');
    expect(foot.map((t) => t.text)).toEqual(['6', '8', '10', '12', '14']);
    expect(foot[0]!.x).toBeCloseTo(tToPx(layout, 0.75), 9);
    // The time labels follow below the numbers.
    expect(Math.min(...texts.filter((t) => t.baseline === 'top').map((t) => t.y))).toBeGreaterThan(foot[0]!.y + 6);
    // Dense cycles: no lines, fewer numbers, none of them touching.
    const dense = buildFigure({ ...input, cycles: { period: 0.01, origin: 0, head: { tick: 0 } } });
    expect(dense.scene.items.some((i) => i.type === 'line' && i.dash === 'dotted')).toBe(false);
    const xs = dense.scene.items.filter((i): i is SceneText => i.type === 'text' && i.y < dense.layout.panels[0]!.y).map((t) => t.x);
    expect(xs.length).toBeGreaterThan(5);
    expect(Math.min(...xs.slice(1).map((x, i) => x - xs[i]!))).toBeGreaterThan(20);
    const tex = figureToTikz(input, { standalone: true, samples: 100 });
    expect(tex).toContain('group c1r1.north west)');
    expect(tex).toContain('xmajorgrids=false');
    expect(tex).toMatch(/xticklabel style=\{yshift=-0\.\d+cm\}/);
  });

  it('draws a gap mark over its lane only, without room of its own', () => {
    const gap = { id: 'n', kind: 'gap' as const, on: 'g', t0: 1.5, t1: 1.5, y0: 0, y1: 0, text: '', color: '#1c2330' };
    const input = figure([{ id: 'x', traces: [trace('g', gate, LOGIC), trace('a', sine)] }], { annotations: [gap] });
    const count = (i: FigureInput) => buildFigure(i).scene.items.length;
    const none = { ...input, annotations: [] };
    expect(count(input)).toBe(count(none) + 2);
    expect(computeLayout(input).panels).toEqual(computeLayout(none).panels);
    expect(count({ ...input, annotations: [{ ...gap, on: 'a' }] })).toBe(count(none));
    expect(count({ ...input, annotations: [{ ...gap, t0: 9 }] })).toBe(count(none));
    const tex = (i: FigureInput) => figureToTikz(i, { standalone: true, samples: 100 }).split('\n').length;
    // The background, two strokes and their colours.
    expect(tex(input) - tex(none)).toBeGreaterThanOrEqual(3);
  });

  it('exports lanes to TikZ from the same geometry, keeping pgfplots axes for the ordinary panels', () => {
    const input = figure([{ id: 'x', traces: [trace('a', sine), trace('g', gate, LOGIC), trace('v', steps([0, 2], [10, 171]), { display: 'bus', busFormat: 'hex' })] }]);
    const tex = figureToTikz(input, { standalone: true, samples: 100 });
    expect((tex.match(/\\nextgroupplot/g) ?? []).length).toBe(3);
    expect((tex.match(/ytick=\\empty/g) ?? []).length).toBe(2);
    expect(tex).toContain('scale only axis,');
    expect(tex).toContain('{0xAB};');
    // Edge of the gate at t = 1 s: the two ends of the transition are centred on it.
    const wave = tex.split('\n').find((l) => l.startsWith('\\draw[') && l.includes('axis cs:0.99'))!;
    const x = [...wave.matchAll(/axis cs:([-\d.e]+),/g)].map((m) => Number(m[1]));
    expect((x[1]! + x[2]!) / 2).toBeCloseTo(1, 6);
    expect(tToPx(computeLayout(input), x[2]!) - tToPx(computeLayout(input), x[1]!)).toBeCloseTo(2, 2);
    // Without lanes the output keeps its former layout.
    expect(figureToTikz(figure([{ id: 'x', traces: [trace('a', sine)] }]), { standalone: true, samples: 100 })).toContain('vertical sep=0.35cm');
  });

  it('writes Z, X, texts and fills of a timing signal to TikZ and to the scene alike', () => {
    const signal = compileTiming({ segments: [{ t: 0, state: 'z' }, { t: 1, state: 'x' }, { t: 2, state: 'bus', label: 'D_{0}', fill: '5' }], end: 4, low: 0, high: 1, transition: 0, timing: { delay: 0 } });
    const input = figure([{ id: 'x', traces: [trace('t', signal, { display: 'bus' })] }]);
    const { items } = buildFigure(input).scene;
    expect(items.some((i) => i.type === 'poly' && i.fill === '#b9e0ff')).toBe(true);
    expect(items.some((i) => i.type === 'text' && i.text === 'D_{0}')).toBe(true);
    const tex = figureToTikz(input, { standalone: true, samples: 100 });
    expect(tex).toContain('{D\\textsubscript{0}};');
    expect(tex).toMatch(/B9E0FF/i);
  });
});
