/**
 * Timing-diagram lanes: a signal drawn as a compact logic or bus row (no vertical axis) in a
 * figure's stacked mode. This module turns a signal into runs of constant state and the runs into
 * scene items; the screen, the image exports and TikZ all use the same items.
 */

import type { Figure, LaneStyle } from '../model/project';
import { isHeavySignal } from '../signals/budget';
import { changes, spanAt } from '../signals/timing';
import type { SignalEval } from '../signals/types';
import { formatSI } from '../units/si';
import { clipConvex, clipPolyline, hatchConvex } from './hatch';
import { estimateWidth, plainText } from './mathtext';
import type { Dash, SceneItem } from './scene';
import { fullRange } from './viewport';

/** Pale cell fills of WaveDrom, for the WaveJSON digits 3 … 9 (yellow, orange, blue, cyan, green, purple, pink). */
export const BUS_FILLS = ['#ffffb4', '#ffe0b9', '#b9e0ff', '#ccfdfe', '#cdfdc5', '#f0c1fb', '#f8d0ce'] as const;

/** Colour of a timing segment's `fill` (WaveJSON digit or #rrggbb); undefined when it has none. */
export const cellColor = (fill: string | undefined): string | undefined => (fill?.startsWith('#') ? fill : BUS_FILLS[Number(fill ?? NaN) - 3]);

/** Lane setting of a signal in a figure, whatever its mode: timing signals are lanes unless set otherwise. */
export function laneSetting(fig: Pick<Figure, 'lanes'>, signalId: string, signal: SignalEval): LaneStyle | undefined {
  return fig.lanes?.[signalId] ?? (signal.states ? { display: signal.states.some((s) => s.state === 'bus') ? 'bus' : 'logic' } : undefined);
}

/** Lane presentation of a signal in a figure; undefined = ordinary trace. */
export function activeLane(fig: Pick<Figure, 'mode' | 'lanes'>, signalId: string, signal: SignalEval): LaneStyle | undefined {
  if (fig.mode !== 'stacked') return undefined;
  const lane = laneSetting(fig, signalId, signal);
  if (!lane || lane.display === 'analog') return undefined;
  // Bus cells need constant stretches: a signal edited into a sine goes back to its trace.
  if (lane.display === 'bus' && !signal.piecewiseConstant) return undefined;
  return lane;
}

/** Height of a lane without annotations, and the space kept free above and below its waveform. */
export const laneHeight = (fontSize: number) => 2.2 * fontSize;
const LANE_INSET = 0.16;
export const laneInset = (height: number) => LANE_INSET * height;

/** Values drawn at the bottom and the top of a lane, and the level from which a value counts as 1. */
export function laneLevels(signal: SignalEval, lane: LaneStyle): { lo: number; hi: number; threshold: number } {
  let [lo, hi] = fullRange(signal) ?? [0, 1];
  // A constant signal has no middle: it is 1 when positive, else 0.
  const flat = !(hi - lo > 1e-12 * Math.max(1, Math.abs(hi), Math.abs(lo)));
  if (flat) {
    if (hi > 0) lo = 0;
    else if (lo < 0) hi = 0;
    else hi = 1;
  }
  return { lo, hi, threshold: lane.threshold ?? (flat ? Number.MIN_VALUE : (lo + hi) / 2) };
}

/** `dense` = more changes than can be told apart (drawn as a solid band); `none` = outside a timing signal (empty). */
export type LaneState = '0' | '1' | 'x' | 'z' | 'bus' | 'dense' | 'none';

export interface LaneRun {
  t0: number;
  t1: number;
  state: LaneState;
  /** Bus runs: the value of the cell, and in timing signals its own text and fill. */
  value?: number;
  label?: string;
  fill?: string;
  /** Timing signals: arrowhead on the edge at t0. */
  arrow?: true;
  /** The edge into this run when a window of uncertainty (state x) is drawn before it. */
  edge?: { t: number; from: LaneState };
}

const MAX_LANE_FEATURES = 20_000;

/** Runs of constant state over [t0, t1]: exact at jumps, by bisection where a sloped signal crosses the threshold. */
export function laneRuns(s: SignalEval, lane: LaneStyle, threshold: number, t0: number, t1: number): LaneRun[] {
  if (!(t1 > t0)) return [];
  if (s.states) return writtenRuns(s.states, s.transition ?? 0, t0, t1);
  const { features, truncated } = s.features(t0, t1, MAX_LANE_FEATURES);
  // A signal over its compute budget answers "undefined": that is not an unknown state.
  if (isHeavySignal(s)) return [];
  if (truncated) return [{ t0, t1, state: 'dense' }];
  const bus = lane.display === 'bus';
  const runs: LaneRun[] = [];
  const push = (a: number, b: number, state: LaneState, value?: number) => {
    if (!(b > a)) return;
    const last = runs[runs.length - 1];
    if (last && last.state === state && last.value === value) last.t1 = b;
    else runs.push({ t0: a, t1: b, state, ...(value !== undefined ? { value } : {}) });
  };
  const stateOf = (v: number): LaneState => (Number.isNaN(v) ? 'x' : v >= threshold ? '1' : '0');
  const segment = (a: number, va: number, b: number, vb: number) => {
    if (bus) return Number.isNaN(va) ? push(a, b, 'x') : push(a, b, 'bus', va);
    const sa = stateOf(va);
    const sb = s.piecewiseConstant ? sa : stateOf(vb);
    if (sa === sb) return push(a, b, sa);
    // Monotonic between features (signal contract), so the state changes once.
    let lo = a;
    let hi = b;
    for (let i = 0; i < 60; i++) {
      const m = (lo + hi) / 2;
      if (m <= lo || m >= hi) break;
      if (stateOf(s.value(m)) === sa) lo = m;
      else hi = m;
    }
    push(a, hi, sa);
    push(hi, b, sb);
  };
  let a = t0;
  let va = s.value(t0);
  for (const f of features) {
    if (f.t <= t0) {
      va = f.right;
      continue;
    }
    if (f.t >= t1) {
      segment(a, va, t1, f.left);
      return runs;
    }
    segment(a, va, f.t, f.left);
    a = f.t;
    va = f.right;
  }
  segment(a, va, t1, s.value(t1));
  return isHeavySignal(s) ? [] : runs;
}

/**
 * Runs of a timing signal: its states as written, equal neighbours joined (except cells). Where a transition may
 * come early or late, the time it may take is unknown (x); it reaches at most to the neighbouring transitions.
 * Runs end at the view, except with a transition time, whose slopes depend on the real lengths.
 */
function writtenRuns(states: NonNullable<SignalEval['states']>, transition: number, t0: number, t1: number): LaneRun[] {
  const start = states[0]!.t0;
  const end = states[states.length - 1]!.t1;
  if (start >= t1 || end <= t0) return [];
  const runs: LaneRun[] = [];
  const push = (r: LaneRun) => {
    // Half a slope may reach into the view.
    if (!(r.t1 > r.t0) || r.t1 + transition / 2 <= t0 || r.t0 - transition / 2 >= t1) return;
    const last = runs[runs.length - 1];
    if (last && last.state === r.state && r.state !== 'bus') last.t1 = r.t1;
    else runs.push(r);
  };
  push({ t0: Math.min(t0, start), t1: start, state: 'none' });
  const parts: Array<(typeof states)[number]> = [];
  for (const s of states) {
    const last = parts[parts.length - 1];
    if (last && !changes(last, s)) parts[parts.length - 1] = { ...last, t1: s.t1 };
    else parts.push(s);
  }
  /** End of the last window. */
  let known = start;
  parts.forEach((s, k) => {
    const prev = parts[k - 1];
    const next = parts[k + 1];
    if (prev && (s.early || s.late)) {
      const from = Math.max(known, prev.t0, s.t0 - (s.early ?? 0));
      known = Math.max(from, Math.min(s.t1, s.t0 + (s.late ?? 0)));
      push({ t0: from, t1: known, state: 'x' });
    } else known = Math.max(known, s.t0);
    push({
      t0: known,
      t1: next ? Math.max(s.t0, s.t1 - (next.early ?? 0)) : s.t1,
      state: s.state,
      ...(s.value !== undefined ? { value: s.value } : {}),
      ...(s.label !== undefined ? { label: s.label } : {}),
      ...(s.fill !== undefined ? { fill: s.fill } : {}),
      ...(s.arrow && s.t0 >= t0 ? { arrow: true as const } : {}),
      ...(prev && (s.early || s.late) ? { edge: { t: s.t0, from: prev.state } } : {}),
    });
  });
  push({ t0: end, t1: Math.max(t1, end), state: 'none' });
  if (!transition) {
    for (const r of runs) {
      r.t0 = Math.max(t0, r.t0);
      r.t1 = Math.min(t1, r.t1);
    }
  }
  return runs;
}

/** Is a pointer `dy` px above the bottom row of a lane `h` px high on the waveform of a timing signal? */
export function onWritten(s: SignalEval, t: number, dy: number, h: number, tol: number): boolean {
  const state = s.states && spanAt(s.states, t)?.state;
  if (!state) return false;
  if (state === 'bus' || state === 'x') return true;
  return Math.abs(dy - (state === '1' ? h : state === 'z' ? h / 2 : 0)) <= tol;
}

/** Text of a bus cell. Hexadecimal and binary need whole numbers; others are written in decimal. */
export function formatBusValue(v: number, format: LaneStyle['busFormat'], unit = '', digits?: number): string {
  if (format === 'si') return formatSI(v, unit, digits ?? 4);
  const r = Math.round(v);
  const whole = Number.isSafeInteger(r) && Math.abs(v - r) <= 1e-9 * Math.max(1, Math.abs(v));
  const sign = v < 0 && r !== 0 ? '−' : '';
  if (whole && format === 'hex') return `${sign}0x${Math.abs(r).toString(16).toUpperCase()}`;
  if (whole && format === 'bin') return `${sign}0b${Math.abs(r).toString(2)}`;
  return String(whole ? r : Number(v.toPrecision(digits ?? 6))).replace(/-/g, '−');
}

/** Text of a value for `room` px: with fewer digits (down to 2) before it has to be cut, so a unit is not lost. */
export function busCellText(v: number, format: LaneStyle['busFormat'], unit: string, room: number, size: number): string {
  for (const digits of [undefined, 3, 2]) {
    const text = formatBusValue(v, format, unit, digits);
    if (estimateWidth(text, size) <= room) return text;
  }
  return fitCell(formatBusValue(v, format, unit), room, size);
}

/** Cell text for `room` px: whole, shortened with "…", or nothing below about 1.5 characters. */
export function fitCell(text: string, room: number, size: number): string {
  if (estimateWidth(text, size) <= room) return text;
  const ch = size * 0.58;
  if (room < 1.5 * ch) return '';
  const n = Math.floor(room / ch) - 1;
  return n >= 1 ? `${text.slice(0, n)}…` : '';
}

/** A written cell text for `room` px. One that is cut loses its markup, so no command is cut in half. */
export function cellLabel(label: string, room: number, size: number): string {
  if (estimateWidth(label, size) <= room) return label;
  return fitCell(plainText(label), room, size).replace(/[\\_^{}$]/g, '\\$&');
}

export interface LaneDrawing {
  /** Pixel position of a time, and the plot's left and right edges. */
  x(t: number): number;
  left: number;
  right: number;
  /** Transition time in seconds (absent = as steep as can be drawn). */
  transition?: number;
  /** Pixel rows of 1 and 0. */
  top: number;
  bottom: number;
  color: string;
  lineWidth: number;
  dash: Dash;
  fontSize: number;
  /** Colours of cell texts, hatching and cell fill. */
  text: string;
  hatch: string;
  fill: string;
  /** Colour of a cell with a fill of its own. */
  cellFill?(fill: string): string;
  unit: string;
  clipId?: string;
  dataId?: string;
  highlight?: boolean;
}

/** Narrowest drawn transition (px): logic edges, and the crossing of two bus cells (so they read as hexagons). */
const LOGIC_SLANT = 2;
const CELL_SLANT = 0.3;

/** Neighbouring runs too narrow to be told apart become one band. */
function mergeDense(runs: LaneRun[], x: (t: number) => number): LaneRun[] {
  const out: LaneRun[] = [];
  const thin = (r: LaneRun) => r.state === 'dense' || (r.state !== 'none' && x(r.t1) - x(r.t0) < 1.5);
  for (let i = 0; i < runs.length; ) {
    let j = i;
    while (j < runs.length && thin(runs[j]!)) j++;
    if (j - i >= 4) {
      out.push({ t0: runs[i]!.t0, t1: runs[j - 1]!.t1, state: 'dense' });
      i = j;
    } else {
      out.push(runs[i]!);
      i++;
    }
  }
  return out;
}

/** Scene items of a lane's waveform. */
export function laneItems(all: LaneRun[], lane: LaneStyle, d: LaneDrawing): SceneItem[] {
  const runs = mergeDense(all, d.x);
  if (runs.length === 0) return [];
  const { top, bottom, clipId, dataId } = d;
  const mid = (top + bottom) / 2;
  const isLevel = (r: LaneRun | undefined) => r?.state === '0' || r?.state === '1' || r?.state === 'z';
  const level = (r: LaneRun) => (r.state === '1' ? top : r.state === 'z' ? mid : bottom);
  /** Neighbours without a drawn transition: the lane ends (or turns into a band) with a straight cut. */
  const isCut = (r: LaneRun | undefined) => !r || r.state === 'dense' || r.state === 'none';
  // Boundaries: the state goes on beyond the visible window, so the outer ones lie outside it.
  const xs = [Math.min(d.left - 20, d.x(runs[0]!.t0)), ...runs.slice(1).map((r) => d.x(r.t0)), Math.max(d.right + 20, d.x(runs[runs.length - 1]!.t1))];
  const slope = d.transition ? d.x(d.transition) - d.x(0) : 0;
  // Slopes may be far larger than the view; what lies outside is left out.
  const cutLine = (p: number[]): number[][] => (slope ? clipPolyline(p, d.left - 20, d.right + 20) : [p]);
  const cutArea = (p: number[]): number[] => (slope ? clipConvex(p, d.left - 20, d.right + 20) : p);
  // Half width of each transition, centred on the exact time of the edge.
  const half = xs.map((_, i) => {
    const a = runs[i - 1];
    const b = runs[i];
    if (!a || !b || isCut(a) || isCut(b)) return 0;
    const w = isLevel(a) && isLevel(b) ? LOGIC_SLANT : Math.max(LOGIC_SLANT, CELL_SLANT * (bottom - top));
    // With a transition time the runs have their real lengths, whatever the view.
    const [from, to] = slope ? [d.x(a.t0), d.x(b.t1)] : [xs[i - 1]!, xs[i + 1]!];
    return Math.min(Math.max(w, slope), 0.4 * Math.min(xs[i]! - from, to - xs[i]!)) / 2;
  });

  const fills: SceneItem[] = [];
  const texts: SceneItem[] = [];
  const outlines: number[][] = [];
  const wave: number[][] = [];
  const hatch: number[][] = [];
  const arrows: SceneItem[] = [];
  let line: number[] = [];

  /** Side of a cell towards neighbour `n`: slanted from a level, pointed towards a cell. `dir` = −1 left, 1 right. */
  const side = (x: number, h: number, n: LaneRun | undefined, dir: -1 | 1): number[] => {
    if (!n || isCut(n)) return dir < 0 ? [x, bottom, x, top] : [x, top, x, bottom];
    // The centre line of Z runs into the point of the cell.
    if (n.state === 'z') return dir < 0 ? [x + h, bottom, x - h, mid, x + h, top] : [x - h, top, x + h, mid, x - h, bottom];
    if (isLevel(n)) {
      const atTop = n.state === '1' ? x + dir * h : x - dir * h;
      const atBottom = n.state === '1' ? x - dir * h : x + dir * h;
      return dir < 0 ? [atBottom, bottom, atTop, top] : [atTop, top, atBottom, bottom];
    }
    return dir < 0 ? [x + h, bottom, x, mid, x + h, top] : [x - h, top, x, mid, x - h, bottom];
  };

  /** Arrowhead on the edge into level run `i`: its own, or that of all edges of the direction. */
  const edgeArrow = (i: number) => {
    const r = runs[i]!;
    const prev = runs[i - 1];
    const from = r.edge?.from ?? prev?.state;
    const all = (lane.arrows === 'rise' && from === '0' && r.state === '1') || (lane.arrows === 'fall' && from === '1' && r.state === '0');
    if ((!r.arrow && !all) || r.state === 'z' || prev?.state === 'dense') return;
    // Without a neighbour the lane begins here, at the left end of the view.
    const starts = !prev || prev.state === 'none';
    const x = r.edge ? d.x(r.edge.t) : prev ? xs[i]! : d.x(r.t0);
    const s = Math.min(4.5, (bottom - top) * 0.25);
    // Left out where the edges are too close together to tell the arrows apart.
    if (Math.min(starts ? Infinity : x - xs[Math.max(0, i - (r.edge ? 2 : 1))]!, xs[i + 1]! - x) <= 2.2 * s || x < d.left - 0.01 || x > d.right + 0.01) return;
    if (starts) wave.push([x, bottom, x, top]);
    const up = r.state === '1' ? -1 : 1;
    const y = prev?.state === 'z' ? (mid + level(r)) / 2 : mid;
    arrows.push({ type: 'poly', points: [x, y + up * s, x + s * 0.75, y - up * s, x - s * 0.75, y - up * s], fill: d.color, dataId });
  };

  runs.forEach((r, i) => {
    if (r.state === 'none') return;
    const xl = xs[i]!;
    const xr = xs[i + 1]!;
    const hl = half[i]!;
    const hr = half[i + 1]!;
    if (isLevel(r)) {
      const y = level(r);
      line.push(xl + hl, y, xr - hr, y);
      const next = runs[i + 1];
      if (!next || !isLevel(next)) {
        wave.push(line);
        line = [];
      }
      edgeArrow(i);
      return;
    }
    const points = [...side(xl, hl, runs[i - 1], -1), ...side(xr, hr, runs[i + 1], 1)];
    if (r.state === 'dense') {
      fills.push({ type: 'poly', points: cutArea(points), fill: d.color, opacity: 0.35, clipId, dataId });
      wave.push([xl, top, xr, top], [xl, bottom, xr, bottom]);
      return;
    }
    if (r.state === 'x') hatch.push(...hatchConvex(cutArea(points)));
    else {
      fills.push({ type: 'poly', points: cutArea(points), fill: r.fill !== undefined && d.cellFill ? d.cellFill(r.fill) : d.fill, clipId, dataId });
      // Centred in the visible part of the cell.
      const a = Math.max(xl + hl, d.left) + 2;
      const b = Math.min(xr - hr, d.right) - 2;
      const text = r.label !== undefined ? cellLabel(r.label, b - a, d.fontSize) : r.value !== undefined ? busCellText(r.value, lane.busFormat, d.unit, b - a, d.fontSize) : '';
      if (text) texts.push({ type: 'text', x: (a + b) / 2, y: mid, text, size: d.fontSize, fill: d.text, anchor: 'middle', baseline: 'middle' });
    }
    // Where the lane ends, the cell stays open like the lines of the other states.
    const openLeft = runs[i - 1]?.state === 'none';
    const openRight = runs[i + 1]?.state === 'none';
    if (openLeft && openRight) outlines.push(points.slice(2, -2), [...points.slice(-2), ...points.slice(0, 2)]);
    else if (openRight) outlines.push([...points.slice(-2), ...points.slice(0, -2)]);
    else if (openLeft) outlines.push([...points.slice(2), ...points.slice(0, 2)]);
    else outlines.push([...points, points[0]!, points[1]!]);
  });

  const stroke = (lines: number[][], width: number, dash: Dash, opacity?: number): SceneItem[] => {
    const polylines = lines.flatMap(cutLine);
    return polylines.length ? [{ type: 'path', polylines, stroke: d.color, width, dash, clipId, ...(opacity !== undefined ? { opacity } : { dataId }) }] : [];
  };
  return [
    ...(d.highlight ? stroke([...wave, ...outlines], d.lineWidth + 6, 'solid', 0.18) : []),
    ...fills,
    ...(hatch.length ? [{ type: 'path' as const, polylines: hatch, stroke: d.hatch, width: 0.8, dash: 'solid' as const, opacity: 0.7, clipId }] : []),
    ...stroke(outlines, d.lineWidth, 'solid'),
    ...stroke(wave, d.lineWidth, d.dash),
    ...arrows,
    ...texts,
  ];
}
