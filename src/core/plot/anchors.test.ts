import { beforeEach, describe, expect, it } from 'vitest';
import type { Annotation } from '../model/project';
import { compiled } from '../../state/compiled';
import { actions, anchorSource, editor, findSignal } from '../../state/store';
import { countFrom, edgesIn, edgeTime, findEdge, nearestEdge } from './anchors';
import { annotationText, connectorPx, labelBetweenLanes } from './annotations';

const st = () => editor.getState();
const ev = (id: string) => anchorSource(st().project, id)!;
const time = (id: string, dir: 'rise' | 'fall' | 'any', index: number) => findEdge(ev(id).signal, { dir, index }, ev(id).base)?.t;
const ann = (i = 0) => st().project.figures[0]!.annotations![i]!;
const lane = (wave: string) => {
  const id = actions.addTimingSignal(true);
  actions.setWave(id, wave);
  return id;
};
const add = (a: Partial<Annotation>) => actions.addAnnotation({ kind: 'dim-t', on: null, t0: 0, t1: 1e-6, y0: 0, y1: 0, text: '', color: '#1c2330', ...a });

beforeEach(() => actions.newProject());

describe('edges of a signal', () => {
  it('timing signals: counted per direction from the start', () => {
    const a = lane('010x10=z');
    expect([time(a, 'rise', 0), time(a, 'fall', 0), time(a, 'fall', 1), time(a, 'rise', 1)]).toEqual([1e-6, 2e-6, 5e-6, undefined]);
    expect(time(a, 'any', 2)).toBeCloseTo(3e-6, 15);
    expect(time(a, 'any', -1)).toBeUndefined();
  });

  it('an endless square wave: any number, also before the start, without looking at all edges', () => {
    const s = actions.addSignal('square'); // 50 Hz
    expect(time(s, 'rise', 0)).toBeCloseTo(0, 12);
    expect(time(s, 'fall', 0)).toBeCloseTo(0.01, 12);
    expect(time(s, 'rise', 1e6)).toBeCloseTo(2e4, 6);
    expect(time(s, 'rise', -3)).toBeCloseTo(-0.06, 12);
    expect(time(s, 'any', 3)).toBeCloseTo(0.03, 12);
  });

  it('a sine: where it crosses the middle, between its peaks', () => {
    const s = actions.addSignal('sine');
    expect(time(s, 'rise', 1)).toBeCloseTo(0.02, 9);
    expect(time(s, 'fall', 0)).toBeCloseTo(0.01, 9);
    const e = findEdge(ev(s).signal, { dir: 'fall', index: 0 }, ev(s).base)!;
    expect([edgeTime(e, 'start'), edgeTime(e, 'end')].map((t) => Number(t.toFixed(6)))).toEqual([0.005, 0.015]);
  });

  it('nearest edge and its number agree, for every kind of signal', () => {
    const ids = [lane('0101x=10=.0'), actions.addSignal('square'), actions.addSignal('sine'), actions.addSignal('triangle'), actions.addSignal('pulse')];
    const chirp = actions.addSignal('chirp');
    ids.push(chirp);
    for (const id of ids) {
      const { signal, base } = ev(id);
      expect(base).toBe(countFrom(findSignal(st().project, id)!, compiled(findSignal(st().project, id)!, st().project)));
      const span = signal.states ? 11e-6 : 0.1;
      const all = edgesIn(signal, base, base + span)!;
      expect(all.length, id).toBeGreaterThan(3);
      for (const e of all) {
        const n = nearestEdge(signal, e.t + span * 1e-5, span * 1e-3, base)!;
        const back = findEdge(signal, n, base)!;
        expect(Math.abs(n.t - e.t), id).toBeLessThan(span * 1e-9);
        expect(Math.abs(back.t - e.t), `${id} ${n.dir} ${n.index}`).toBeLessThan(span * 1e-9);
      }
    }
  });
});

describe('anchored annotations', () => {
  it('follow the edge, and the time in the text with them; undo takes both back', () => {
    const a = lane('0.1.');
    const b = lane('0..1');
    add({ t0: 2.1e-6, t1: 2.95e-6, text: 't_{SU} = {Δt}' });
    actions.attachAnnotation(ann().id, 2e-7);
    expect([ann().a0, ann().a1]).toEqual([{ signal: a, dir: 'rise', index: 0 }, { signal: b, dir: 'rise', index: 0 }]);
    expect([ann().t0, ann().t1].map((t) => Number((t * 1e6).toFixed(9)))).toEqual([2, 3]);
    expect(annotationText(ann())).toBe('t_{SU} = 1 µs');
    actions.setWave(b, '0...1');
    expect(annotationText(ann())).toBe('t_{SU} = 2 µs');
    actions.undo();
    expect(annotationText(ann())).toBe('t_{SU} = 1 µs');
  });

  it('stay at the last place when the edge or the signal goes, and come back with the edge', () => {
    const a = lane('0.10');
    add({ kind: 'text', text: 'here', t0: 2e-6, t1: 2e-6, a0: { signal: a, dir: 'rise', index: 0 } });
    actions.setWave(a, '0...');
    expect([ann().t0, ann().a0?.index]).toEqual([2e-6, 0]);
    actions.setWave(a, '0..1');
    expect([ann().t0, ann().t1].map((t) => Number((t * 1e6).toFixed(9)))).toEqual([3, 3]);
    actions.deleteSignal(a);
    expect(Number((ann().t0 * 1e6).toFixed(9))).toBe(3);
    expect(ann()).not.toHaveProperty('a0');
  });

  it('attach and detach one end; {Δt} as an index is ordinary text', () => {
    const a = lane('0.1.');
    add({ kind: 'arrow', t0: 0, t1: 1.9e-6 });
    actions.attachEnd(ann().id, 'a1', a);
    expect(ann().a1).toEqual({ signal: a, dir: 'rise', index: 0 });
    expect(ann().y1).toBe(0.5);
    actions.attachEnd(ann().id, 'a1', null);
    expect(ann()).not.toHaveProperty('a1');
    expect(annotationText({ ...ann(), text: 'v_{Δt}', t0: 0, t1: 1 })).toBe('v_{Δt}');
  });

  it('a point without an edge keeps its time', () => {
    const a = lane('0.1.');
    add({ kind: 'text', text: 'x', t0: 1e-6, t1: 1e-6, a0: { signal: a, dir: 'any', index: null } });
    actions.setWave(a, '01..');
    expect(ann().t0).toBe(1e-6);
  });
});

describe('connectors', () => {
  it('begin and end at their points in every shape', () => {
    const g = { x0: 10, y0: 20, x1: 110, y1: 80 };
    for (const s of ['-', '~', '-~', '~-', '-|', '|-', '-|-'] as const) {
      const { points, labelX, labelY } = connectorPx(s, g);
      expect([points[0], points[1], points.at(-2), points.at(-1)].map((v) => Number(v!.toFixed(9))), s).toEqual([10, 20, 110, 80]);
      expect(points.every((v, i) => (i % 2 ? v >= 20 && v <= 80 : v >= 10 && v <= 110)), s).toBe(true);
      expect(labelX >= 10 && labelX <= 110 && labelY === 50, s).toBe(true);
    }
  });

  it('labels keep clear of the levels of the lanes around them', () => {
    const lanes = (...levels: Array<[number, number]>) => ({ panels: levels.map(([top, bottom]) => ({ lane: { top, bottom } })) }) as unknown as Parameters<typeof labelBetweenLanes>[0];
    const l = lanes([10, 28], [40.5, 58.5]);
    // Between two lanes: a little smaller, letters and backing inside the gap.
    const a = labelBetweenLanes(l, 't_{PD}', 34.25, 11, 1);
    expect(a.box).toEqual([29, 39.5]);
    expect(a.size).toBeGreaterThan(0.85 * 11);
    expect(a.size).toBeLessThan(11);
    expect(a.y - 0.38 * a.size).toBeGreaterThanOrEqual(29 - 1e-9);
    expect(a.y + 0.65 * a.size).toBeLessThanOrEqual(39.5 + 1e-9);
    // Enough room inside a lane: unchanged there, moved in from its edge.
    expect(labelBetweenLanes(l, 'td', 19, 11, 1)).toMatchObject({ y: 19, size: 11 });
    expect(labelBetweenLanes(l, 'td', 12, 11, 1).y).toBeCloseTo(11 + 0.38 * 11, 9);
    // Too large for the gap, or no lanes: as before.
    expect(labelBetweenLanes(l, 'td', 34, 30, 1)).toEqual({ y: 34, size: 30 });
    expect(labelBetweenLanes(lanes(), 'td', 34, 11, 1)).toMatchObject({ y: 34, size: 11 });
  });
});
