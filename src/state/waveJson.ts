/** WaveJSON documents (WaveDrom) → timing signals with their figure settings, and back. */

import { MAX_LABEL, MAX_SPACE, MAX_TIME } from '../core/io/project-file';
import { exportText, formatWave, gapCycles, importText, parseWave, type WaveDoc } from '../core/io/wavejson';
import type { Annotation, CycleLabels, Figure, FigureCycles, LaneStyle, Panel, SignalDef, TimingSignalDef } from '../core/model/project';
import type { CycleGrid, TimingSegment } from '../core/model/signal-defs';
import { laneSetting } from '../core/plot/lanes';
import { compileTiming, mergeEqual } from '../core/signals/timing';
import { formatSI } from '../core/units/si';
import { setBuilder, type SignalSet } from './builder';

const clean = (v: number) => Number(v.toPrecision(15)) + 0;

export interface WaveSet extends SignalSet {
  annotations: Array<Omit<Annotation, 'id'>>;
  lanes: Record<string, LaneStyle>;
  cycles: FigureCycles;
  /** End of the last lane. */
  duration: number;
}

/** Gap mark in the middle of a cycle. */
export const gapMark = (s: TimingSignalDef, grid: CycleGrid, cycle: number): Omit<Annotation, 'id'> => {
  const t = clean(s.timing.delay + grid.origin + (cycle + 0.5) * grid.period);
  return { kind: 'gap', on: s.id, t0: t, t1: t, y0: 0, y1: 0, text: '', color: '#1c2330' };
};

/** Signals, groups and figure settings of a document whose cycle lasts `period` seconds, or what is wrong with it. */
export function buildWaveImport(doc: WaveDoc, period: number, newId: (p: string) => string, colorStart = 0): WaveSet | string {
  if (!(period > 0) || !(period <= MAX_TIME)) return 'The cycle period must be greater than 0.';
  const B = setBuilder(newId, colorStart);
  const groups: Panel[] = [];
  const annotations: WaveSet['annotations'] = [];
  const lanes: WaveSet['lanes'] = {};
  let duration = 0;
  let space = 0;
  let n = 0;
  for (const block of doc.blocks) {
    const members: TimingSignalDef[] = [];
    for (const row of block.rows) {
      if (!row) {
        space++;
        continue;
      }
      n++;
      // "[" and "]" delimit names in expressions.
      const name = importText(row.name.replace(/\[/g, '(').replace(/\]/g, ')')) || `Lane ${n}`;
      const who = row.name ? `“${row.name}”` : `Lane ${n}`;
      if (name.length > MAX_LABEL) return `The name of lane ${n} is longer than ${MAX_LABEL} characters.`;
      const grid: CycleGrid = { period: clean(period * row.period), origin: 0 };
      const w = parseWave(row.wave, row.labels, grid);
      if (typeof w === 'string') return `${who}: ${w}`;
      const delay = clean(-row.phase * period);
      const end = delay + w.end;
      if (Math.abs(delay) > MAX_TIME || Math.abs(end) > MAX_TIME) return `${who} reaches beyond ±${MAX_TIME.toLocaleString('en')} s.`;
      const s = B.timing(name, { segments: w.segments, end: w.end, low: 0, high: 1, transition: 0, grid }, delay);
      members.push(s);
      duration = Math.max(duration, end);
      if (space) lanes[s.id] = { display: w.cells ? 'bus' : 'logic', space: Math.min(space, MAX_SPACE) };
      space = 0;
      for (const c of w.gaps) annotations.push(gapMark(s, grid, c));
    }
    if (!members.length) continue;
    const last = groups[groups.length - 1];
    if (block.name === undefined && last && !last.share) {
      last.traces.push(...members.map((s) => ({ signalId: s.id })));
      continue;
    }
    const g = B.group(block.name ?? '', members, { share: block.name !== undefined });
    if (block.name === undefined) delete g.name;
    groups.push(g);
  }
  return {
    signals: B.signals,
    groups,
    annotations,
    lanes,
    cycles: { period, origin: 0, ...(doc.head ? { head: doc.head } : {}), ...(doc.foot ? { foot: doc.foot } : {}) },
    duration: duration > 0 ? duration : period,
  };
}

export interface WaveExport {
  text: string;
  /** Names of the signals that are left out. */
  skipped: string[];
  /** What the file does not say exactly. */
  notes: string[];
}

/** Shown timing signals of a figure, in order. */
const timingSignals = (signals: readonly SignalDef[], fig: Figure) =>
  fig.panels.flatMap((g) => g.traces.map((t) => signals.find((s) => s.id === t.signalId))).filter((s): s is TimingSignalDef => s?.kind === 'timing' && s.style.visible);

const gridOf = (s: TimingSignalDef): CycleGrid => s.grid ?? { period: 1e-6, origin: s.segments[0]!.t };

/** Cycle for which most lanes are written with whole multiples: that of the figure, else the shortest of its lanes. */
export function defaultExportCycle(signals: readonly SignalDef[], fig: Figure): number {
  const periods = timingSignals(signals, fig).map((s) => gridOf(s).period);
  return fig.cycles?.period ?? (periods.length ? Math.min(...periods) : 1e-6);
}

/** Lane with its times moved to multiples of `step`; states left without length are dropped. */
function rounded(s: TimingSignalDef, grid: CycleGrid, step: number): { segments: TimingSegment[]; end: number; shift: number; dropped: number } {
  let shift = 0;
  const at = (t: number, by: number) => {
    const r = clean(grid.origin + Math.round((t - grid.origin) / by) * by);
    shift = Math.max(shift, Math.abs(r - t));
    return r;
  };
  const end = Math.max(at(s.end, grid.period), clean(grid.origin + grid.period));
  const all = mergeEqual(s.segments).map((g) => ({ ...g, t: at(g.t, step) }));
  const kept = all.filter((g, i) => g.t < end && (all[i + 1]?.t ?? Infinity) > g.t);
  return { segments: mergeEqual(kept), end, shift, dropped: all.length - kept.length };
}

/** WaveJSON text of a figure whose cycle lasts `period` seconds. Times off the cycles are rounded, and `notes` says by how much. */
export function exportWaveJson(signals: readonly SignalDef[], fig: Figure, period: number): WaveExport {
  const notes: string[] = [];
  const skipped: string[] = [];
  const rows: string[] = [];
  const origin = fig.cycles && Math.abs(fig.cycles.period / period - 1) < 1e-9 ? fig.cycles.origin : 0;

  const lane = (s: TimingSignalDef): string | null => {
    const style = laneSetting(fig, s.id, compileTiming(s));
    // Cycles count from the first state of the lane. WaveDrom only knows periods of whole and half cycles.
    const own = gridOf(s).period;
    const ratio = Math.round((own / period) * 2) / 2;
    const fits = ratio >= 0.5 && Math.abs(own / period / ratio - 1) < 1e-9;
    const grid: CycleGrid = { period: fits ? own : period, origin: s.segments[0]!.t };
    const gaps = gapCycles(fig.annotations, s, grid);
    let written: Pick<TimingSignalDef, 'segments' | 'end'> = s;
    let w = formatWave(s, grid, style?.arrows, gaps);
    for (const step of [grid.period / 2, grid.period]) {
      if (w) break;
      const r = rounded(s, grid, step);
      w = formatWave(r, grid, style?.arrows, gaps);
      if (!w) continue;
      written = r;
      if (r.shift > 1e-9 * grid.period) notes.push(`${s.name}: times rounded to the cycles, by up to ${formatSI(r.shift, 's', 3)}.`);
      if (r.dropped) notes.push(`${s.name}: ${r.dropped} short state${r.dropped === 1 ? '' : 's'} left out.`);
      const heads = (x: readonly TimingSegment[]) => x.filter((g) => g.arrow).length;
      if (heads(r.segments) < heads(s.segments)) notes.push(`${s.name}: some edge arrows left out.`);
    }
    if (!w) {
      notes.push(`${s.name}: too long for this cycle period, so it is left out.`);
      return null;
    }
    // What the text does not hold: compare with what reading it would give.
    const back = parseWave(w.wave, w.labels, grid);
    if (typeof back !== 'string') {
      const lost = new Set<string>();
      if (back.gaps.length < gaps.length) lost.add('gap marks where a state begins');
      if (mergeEqual(written.segments).filter((g) => g.arrow).length > back.segments.filter((g) => g.arrow).length) lost.add('some edge arrows');
      for (const g of s.segments) {
        if (g.early || g.late) lost.add('timing uncertainty');
        if (g.value !== undefined) lost.add('cell values');
        if (g.fill?.startsWith('#')) lost.add('own cell colours');
      }
      if (s.transition > 0) lost.add('transition time');
      if (lost.size) notes.push(`${s.name}: ${[...lost].join(', ')} not in the file.`);
    }
    const labels = w.labels.map(exportText);
    while (labels.length && !labels[labels.length - 1]) labels.pop();
    const phase = clean(-(s.timing.delay + grid.origin - origin) / period);
    const o = {
      name: exportText(s.name),
      wave: w.wave,
      ...(labels.length ? { data: labels } : {}),
      ...(fits && ratio !== 1 ? { period: ratio } : {}),
      ...(phase !== 0 ? { phase } : {}),
    };
    return `{ ${Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : JSON.stringify(v)}`).join(', ')} }`;
  };

  for (const g of fig.panels) {
    const lines: string[] = [];
    for (const { signalId } of g.traces) {
      const s = signals.find((x) => x.id === signalId);
      if (!s?.style.visible) continue;
      const row = s.kind === 'timing' ? lane(s) : null;
      if (s.kind !== 'timing') skipped.push(s.name);
      if (!row) continue;
      lines.push(...Array<string>(fig.lanes?.[s.id]?.space ?? 0).fill('{}'), row);
    }
    if (!lines.length) continue;
    if (g.share && g.name) rows.push(`[${JSON.stringify(exportText(g.name))},\n${lines.map((l) => `      ${l}`).join(',\n')}\n    ]`);
    else rows.push(...lines);
  }

  const parts = [`  "signal": [\n${rows.map((r) => `    ${r}`).join(',\n')}\n  ]`];
  const labels = (l: CycleLabels) => JSON.stringify({ ...l, ...(l.text ? { text: exportText(l.text) } : {}) });
  const c = fig.cycles;
  if (c?.head || c?.foot) {
    if (Math.abs(c.period / period - 1) < 1e-9) {
      if (c.head) parts.push(`  "head": ${labels(c.head)}`);
      if (c.foot) parts.push(`  "foot": ${labels(c.foot)}`);
    } else notes.push(`The cycle numbers are left out: they count cycles of ${formatSI(c.period, 's', 4)}.`);
  }
  return { text: `{\n${parts.join(',\n')}\n}\n`, skipped, notes };
}
