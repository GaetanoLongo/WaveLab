/**
 * WaveJSON wave strings ("01.x=..z", one character per cycle) ↔ timing segments. Used by the shorthand
 * field of timing signals. Characters and their meaning: docs/design/timing-diagrams.md §8.2.
 */

import type { LaneStyle } from '../model/project';
import type { CycleGrid, TimingParams, TimingSegment } from '../model/signal-defs';
import { mergeEqual } from '../signals/timing';
import { MAX_LABEL, MAX_TIME } from './project-file';

/** Longest wave accepted (cycles). */
export const MAX_CYCLES = 10_000;

export interface ParsedWave {
  segments: TimingSegment[];
  end: number;
  /** Set by P, H (rising) and N, L (falling): WaveLab draws arrows on all edges of a direction. */
  arrows?: LaneStyle['arrows'];
  /** The wave has gap marks (read as ".", not drawn yet). */
  gaps: boolean;
  /** Bus cells in the wave. */
  cells: number;
}

/** Without the residue of cycle · period (3 · 1 µs = 2.9999999999999997 µs). */
const clean = (t: number) => Number(t.toPrecision(15)) + 0;

const LEVELS: Record<string, '0' | '1' | 'x' | 'z'> = { '0': '0', '1': '1', x: 'x', z: 'z', h: '1', H: '1', u: '1', l: '0', L: '0', d: '0' };
const ARROWS: Record<string, LaneStyle['arrows']> = { P: 'rise', H: 'rise', N: 'fall', L: 'fall' };

/** Segments of a wave, or a message saying what is wrong with it. `labels`: texts of the bus cells in order. */
export function parseWave(wave: string, labels: readonly string[], grid: CycleGrid): ParsedWave | string {
  const src = wave.replace(/\s+/g, '');
  if (!src) return 'The wave is empty. Example: 01.x=..z';
  if (src.length > MAX_CYCLES) return `The wave is longer than ${MAX_CYCLES} cycles.`;
  if (!(grid.period > 0) || !Number.isFinite(grid.period + grid.origin)) return 'The cycle period must be greater than 0.';
  const at = (cycle: number) => clean(grid.origin + cycle * grid.period);
  const end = at(src.length);
  if (Math.abs(end) > MAX_TIME || Math.abs(grid.origin) > MAX_TIME) return `The wave reaches beyond ±${MAX_TIME.toLocaleString('en')} s.`;

  const all: TimingSegment[] = [];
  let clock: 'p' | 'n' | null = null;
  let arrows: LaneStyle['arrows'];
  let gaps = false;
  let cells = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    arrows ??= ARROWS[ch];
    if (ch === '.' || ch === '|') {
      if (i === 0) return `The wave cannot start with “${ch}”: there is no state to extend yet.`;
      gaps ||= ch === '|';
    } else if (/[pPnN]/.test(ch)) clock = ch.toLowerCase() as 'p' | 'n';
    else {
      clock = null;
      const level = LEVELS[ch];
      if (level) all.push({ t: at(i), state: level });
      else if (/[=2-9]/.test(ch)) {
        const label = labels[cells++]?.trim();
        if (label && label.length > MAX_LABEL) return `A cell text is longer than ${MAX_LABEL} characters.`;
        // "2" is the colourless cell, like "=".
        all.push({ t: at(i), state: 'bus', ...(label ? { label } : {}), ...(/[3-9]/.test(ch) ? { fill: ch } : {}) });
      } else return `“${ch}” (character ${i + 1}) is not a wave character. Use 0 1 x z = 2–9 . p n h l.`;
    }
    if (clock) all.push({ t: at(i), state: clock === 'p' ? '1' : '0' }, { t: at(i + 0.5), state: clock === 'p' ? '0' : '1' });
  }
  for (let i = 0; i < all.length; i++) {
    if (!((all[i + 1]?.t ?? end) > all[i]!.t)) return 'The cycle period is too short for the start time of the lane.';
  }
  return { segments: mergeEqual(all), end, ...(arrows ? { arrows } : {}), gaps, cells };
}

/**
 * The wave and cell texts of a lane whose transitions all lie on the cycle grid (half cycles for clocks),
 * or null if the shorthand cannot express it. With `arrows`, matching clocks are written P / N.
 */
export function formatWave(p: Pick<TimingParams, 'segments' | 'end'>, grid: CycleGrid, arrows?: LaneStyle['arrows']): { wave: string; labels: string[] } | null {
  const half = (t: number): number => {
    const x = ((t - grid.origin) / grid.period) * 2;
    const h = Math.round(x);
    return Math.abs(x - h) <= 2e-6 ? h : NaN;
  };
  const cycles = half(p.end) / 2;
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > MAX_CYCLES) return null;
  const starts = new Map<number, TimingSegment>();
  const segments = mergeEqual(p.segments);
  for (const s of segments) {
    const h = half(s.t);
    if (Number.isNaN(h) || starts.has(h)) return null;
    starts.set(h, s);
  }
  if (!starts.has(0) || half(segments[0]!.t) !== 0) return null;

  let wave = '';
  let clock: 'p' | 'n' | null = null;
  let now: TimingSegment['state'] = 'x';
  for (let i = 0; i < cycles; i++) {
    const s = starts.get(2 * i);
    const mid = starts.get(2 * i + 1);
    if (s) now = s.state;
    if (mid) {
      const c: 'p' | 'n' | null = now === '1' && mid.state === '0' ? 'p' : now === '0' && mid.state === '1' ? 'n' : null;
      if (!c) return null;
      wave += c === clock ? '.' : (c === 'p' && arrows === 'rise') || (c === 'n' && arrows === 'fall') ? c.toUpperCase() : c;
      clock = c;
      now = mid.state;
      continue;
    }
    // After a clock "." would go on ticking, so the level is written out.
    if (s || clock) wave += now !== 'bus' ? now : s?.fill && /^[3-9]$/.test(s.fill) ? s.fill : '=';
    else wave += '.';
    clock = null;
  }
  return { wave, labels: segments.filter((s) => s.state === 'bus').map((s) => s.label ?? '') };
}

/** Cell texts typed in one line: a JSON list, or separated by commas, or (without any comma) by spaces. */
export function splitData(text: string): string[] {
  const src = text.trim();
  if (!src) return [];
  if (src.startsWith('[')) {
    try {
      const v: unknown = JSON.parse(src);
      if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v.map(String);
    } catch {
      // Not a list after all: "[7:0] [3:0]" are ordinary texts.
    }
  }
  return src.includes(',') ? src.split(',').map((x) => x.trim()) : src.split(/\s+/);
}

/** Cell texts in the simplest form that `splitData` reads back unchanged. */
export function joinData(labels: readonly string[]): string {
  const list = [...labels];
  while (list.length && !list[list.length - 1]) list.pop();
  const same = (text: string) => {
    const back = splitData(text);
    return back.length === list.length && back.every((x, i) => x === list[i]);
  };
  return [list.join(' '), list.join(', ')].find(same) ?? JSON.stringify(list);
}

/**
 * Keep what the shorthand does not show when a lane is rewritten: numeric values and custom colours follow
 * their cell (by order, like the texts), uncertainty windows their transition (same time and state).
 */
export function carryOver(old: readonly TimingSegment[], next: readonly TimingSegment[], period: number): TimingSegment[] {
  const cells = old.filter((s) => s.state === 'bus');
  let k = 0;
  let j = 0;
  return next.map((s) => {
    const out = { ...s };
    if (s.state === 'bus') {
      const c = cells[k++];
      if (c?.value !== undefined) out.value = c.value;
      if (c?.fill?.startsWith('#') && out.fill === undefined) out.fill = c.fill;
    }
    while (j < old.length && old[j]!.t < s.t - 1e-6 * period) j++;
    const o = old[j];
    if (o && o.state === s.state && Math.abs(o.t - s.t) <= 1e-6 * period) {
      if (o.early !== undefined) out.early = o.early;
      if (o.late !== undefined) out.late = o.late;
    }
    return out;
  });
}

/** The same cycles with another period. */
export function rescale(p: TimingParams, grid: CycleGrid, period: number): Pick<TimingParams, 'segments' | 'end'> {
  const at = (t: number) => clean(grid.origin + ((t - grid.origin) / grid.period) * period);
  return { segments: p.segments.map((s) => ({ ...s, t: at(s.t) })), end: at(p.end) };
}
