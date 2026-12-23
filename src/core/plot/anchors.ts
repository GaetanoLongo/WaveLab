/**
 * Edges of a signal as anchors for annotations: "the third rising edge of CLK". Edges are counted from the
 * start of the signal, so an anchor does not depend on the view. Rules: docs/CONVENTIONS.md, "Anchored annotations".
 */

import type { Annotation, EdgeRef, SignalDef } from '../model/project';
import { transitions } from '../signals/timing';
import type { SignalEval } from '../signals/types';
import { laneLevels } from './lanes';

export interface Edge {
  t: number;
  /** Where a sloped transition, or the window it may fall in, begins and ends. */
  start: number;
  end: number;
  /** null = neither (to or from X, Z, a cell, an undefined stretch). */
  dir: 'rise' | 'fall' | null;
}

const MAX_EDGES = 20_000;

/** Edges with a <= t < b in order, or null if there are too many. */
export function edgesIn(s: SignalEval, a: number, b: number): Edge[] | null {
  if (s.states) {
    const half = (s.transition ?? 0) / 2;
    const spans = new Map(s.states.map((x) => [x.index, x]));
    return transitions(s.states)
      .filter((e) => e.t >= a && e.t < b)
      .map((e) => {
        const { early = 0, late = 0 } = spans.get(e.index)!;
        const [lo, hi] = early || late ? [early, late] : [half, half];
        return { t: e.t, start: e.t - lo, end: e.t + hi, dir: e.from === '0' && e.to === '1' ? 'rise' : e.from === '1' && e.to === '0' ? 'fall' : null };
      });
  }
  if (s.piecewiseConstant) {
    const q = s.features(a, b, MAX_EDGES);
    if (q.truncated) return null;
    return q.features
      .filter((f) => f.kind === 'jump' && f.t >= a && f.t < b)
      .map((f) => ({ t: f.t, start: f.t, end: f.t, dir: f.right > f.left ? 'rise' : f.right < f.left ? 'fall' : null }));
  }
  // Sloped signals: where they cross the middle of their range. The slope begins and ends at a corner or a peak.
  const pad = s.period ?? s.scale ?? b - a;
  const from = a - pad;
  const to = b + pad;
  const q = s.features(from, to, MAX_EDGES);
  if (q.truncated) return null;
  const { threshold } = laneLevels(s, { display: 'logic' });
  const out: Edge[] = [];
  const add = (t: number, start: number, end: number, up: boolean) => {
    if (t >= a && t < b) out.push({ t, start, end, dir: up ? 'rise' : 'fall' });
  };
  let t0 = from;
  let v0 = s.value(from);
  const segment = (t1: number, v1: number) => {
    if (Number.isNaN(v0) || Number.isNaN(v1) || v0 >= threshold === v1 >= threshold) return;
    let lo = t0;
    let hi = t1;
    for (let i = 0; i < 80; i++) {
      const m = (lo + hi) / 2;
      if (m <= lo || m >= hi) break;
      if (s.value(m) >= threshold === v0 >= threshold) lo = m;
      else hi = m;
    }
    add(hi, t0, t1, v1 > v0);
  };
  for (const f of q.features) {
    if (f.t <= t0) {
      v0 = f.right;
      continue;
    }
    segment(f.t, f.left);
    if (!Number.isNaN(f.left) && !Number.isNaN(f.right) && f.left >= threshold !== f.right >= threshold) add(f.t, f.t, f.t, f.right > f.left);
    t0 = f.t;
    v0 = f.right;
  }
  segment(to, s.left?.(to) ?? s.value(to));
  return out;
}

/** Time from which the edges of a signal are counted: its first instant, or its start time when it has no beginning. */
export const countFrom = (def: SignalDef, s: SignalEval): number => (s.extent && Number.isFinite(s.extent[0]) ? s.extent[0] : def.kind === 'derived' ? 0 : def.timing.delay);

const matches = (e: Edge, dir: EdgeRef['dir']) => dir === 'any' || e.dir === dir;
/** Rounding of an edge that lies at the counting origin must not change its number. */
const slack = (s: SignalEval) => 1e-6 * (s.period ?? s.scale ?? 0);

/** One period of edges from the counting origin (periodic signals without a beginning). */
function cycle(s: SignalEval, base: number): Edge[] | null {
  return edgesIn(s, base - slack(s), base - slack(s) + s.period!);
}

const isEndless = (s: SignalEval) => s.period !== undefined && !(s.extent && Number.isFinite(s.extent[0]));

function find(s: SignalEval, dir: EdgeRef['dir'], index: number, base: number): Edge | null {
  if (isEndless(s)) {
    const list = cycle(s, base)?.filter((e) => matches(e, dir));
    if (!list?.length) return null;
    const turn = Math.floor(index / list.length);
    const e = list[index - turn * list.length]!;
    const dt = turn * s.period!;
    return { ...e, t: e.t + dt, start: e.start + dt, end: e.end + dt };
  }
  const a = base - slack(s);
  if (s.states || (s.extent && Number.isFinite(s.extent[1]))) {
    if (index < 0) return null;
    const list = edgesIn(s, a, (s.extent?.[1] ?? base) + slack(s) + Number.EPSILON * Math.abs(s.extent?.[1] ?? 1) * 4);
    return list?.filter((e) => matches(e, dir))[index] ?? null;
  }
  // No period and no end: look further and further away.
  for (let w = (s.scale ?? 1) * 4, i = 0; i < 24; i++, w *= 2) {
    const list = index >= 0 ? edgesIn(s, a, a + w) : edgesIn(s, a - w, a);
    if (!list) return null;
    const hits = list.filter((e) => matches(e, dir));
    const e = hits[index >= 0 ? index : hits.length + index];
    if (e) return e;
  }
  return null;
}

const cache = new WeakMap<SignalEval, Map<string, Edge | null>>();

/** The edge an anchor names; null when the signal has no such edge (any more). */
export function findEdge(s: SignalEval, ref: Pick<EdgeRef, 'dir' | 'index'>, base: number): Edge | null {
  if (ref.index === null) return null;
  let m = cache.get(s);
  if (!m) cache.set(s, (m = new Map()));
  const key = `${base}|${ref.dir}|${ref.index}`;
  let e = m.get(key);
  if (e === undefined) {
    e = find(s, ref.dir, ref.index, base);
    // A drag asks for one edge of ever new signals, so the map stays small; this is for long sessions on one signal.
    if (m.size > 2000) m.clear();
    m.set(key, e);
  }
  return e;
}

export const edgeTime = (e: Edge, at: EdgeRef['at']) => (at === 'start' ? e.start : at === 'end' ? e.end : e.t);

/** The edge nearest to `t` within `tol`, as an anchor. */
export function nearestEdge(s: SignalEval, t: number, tol: number, base: number): { dir: EdgeRef['dir']; index: number; t: number } | null {
  let best: Edge | null = null;
  for (const e of edgesIn(s, t - tol, t + tol + Number.EPSILON * Math.abs(t) * 4) ?? []) if (!best || Math.abs(e.t - t) < Math.abs(best.t - t)) best = e;
  if (!best) return null;
  const dir = best.dir ?? 'any';
  const count = (a: number, b: number) => edgesIn(s, a, b)?.filter((e) => matches(e, dir)).length;
  const a = base - slack(s);
  let index: number | undefined;
  if (isEndless(s)) {
    const p = s.period!;
    const turn = Math.floor((best.t - a) / p);
    const list = cycle(s, base)?.filter((e) => matches(e, dir));
    if (!list?.length) return null;
    // The same edge within one period, whatever the rounding.
    const rel = best.t - turn * p;
    let k = 0;
    let shift = 0;
    list.forEach((e, i) => {
      for (const d of [-1, 0, 1]) {
        if (Math.abs(e.t + d * p - rel) < Math.abs(list[k]!.t + shift * p - rel)) {
          k = i;
          shift = d;
        }
      }
    });
    index = (turn + shift) * list.length + k;
  } else {
    // Half the way to a neighbour is far enough to count this edge itself out.
    const n = best.t >= a ? count(a, best.t) : count(best.t, a);
    if (n !== undefined) index = best.t >= a ? n : -n;
  }
  return index === undefined ? null : { dir, index, t: best.t };
}

/** Height (in units of the signal) at which an arrow meets its edges: the middle of its range, as in the lane. */
export function edgeLevel(s: SignalEval): number {
  const { lo, hi } = laneLevels(s, { display: 'logic' });
  return (lo + hi) / 2;
}

/** Position of both ends of an annotation from its anchors, for the fields that differ from the stored ones; null if none does. */
export function anchoredPosition(a: Annotation, lookup: (id: string) => { signal: SignalEval; base: number } | undefined): Partial<Annotation> | null {
  const out: Partial<Annotation> = {};
  for (const [ref, t, y] of [[a.a0, 't0', 'y0'], [a.a1, 't1', 'y1']] as const) {
    const s = ref && lookup(ref.signal);
    if (!s) continue;
    const e = findEdge(s.signal, ref, s.base);
    // Without its edge the annotation stays where it was.
    if (e) out[t] = Number(edgeTime(e, ref.at).toPrecision(15));
    if (a.kind === 'arrow') out[y] = edgeLevel(s.signal);
  }
  // Text and level markers have one instant.
  if (out.t0 !== undefined && (a.kind === 'text' || a.kind === 'dim-y')) out.t1 = out.t0;
  for (const k of Object.keys(out) as Array<'t0' | 't1' | 'y0' | 'y1'>) if (!Number.isFinite(out[k]) || out[k] === a[k]) delete out[k];
  return Object.keys(out).length ? out : null;
}
