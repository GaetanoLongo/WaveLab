/** WaveJSON documents (WaveDrom) → timing signals with their figure settings, and back. */

import { MAX_LABEL, MAX_SPACE, MAX_TIME } from '../core/io/project-file';
import { exportEdgeText, exportText, formatEdge, formatWave, gapCycles, importEdgeText, importText, parseEdge, parseWave, type WaveDoc } from '../core/io/wavejson';
import type { Annotation, CycleLabels, EdgeRef, Figure, FigureCycles, LaneStyle, Panel, SignalDef, TimingSignalDef } from '../core/model/project';
import type { CycleGrid, TimingSegment } from '../core/model/signal-defs';
import { countFrom, nearestEdge } from '../core/plot/anchors';
import { annotationText } from '../core/plot/annotations';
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
  /** What could not be taken over. */
  notes: string[];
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
  const nodes = new Map<string, { s: TimingSignalDef; t: number; tol: number }>();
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
      [...row.node].forEach((c, i) => {
        if (c !== '.' && !/\s/.test(c) && !nodes.has(c)) nodes.set(c, { s, t: clean(delay + i * grid.period), tol: grid.period * 1e-3 });
      });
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
  const ref = ({ s, t, tol }: { s: TimingSignalDef; t: number; tol: number }): EdgeRef => {
    const ev = compileTiming(s);
    const e = nearestEdge(ev, t, tol, countFrom(s, ev));
    return { signal: s.id, dir: e?.dir ?? 'any', index: e?.index ?? null };
  };
  const notes: string[] = [];
  const used = new Set<string>();
  for (const text of doc.edges) {
    const e = parseEdge(text);
    const from = e && nodes.get(e.from);
    const to = e && nodes.get(e.to);
    if (!from || !to) {
      notes.push(`The connector “${text.slice(0, 40)}” is left out: ${e ? 'one of its points is not in a lane' : 'its shape is not known'}.`);
      continue;
    }
    if (e.label.length > MAX_LABEL) return `The text of the connector ${e.from}–${e.to} is longer than ${MAX_LABEL} characters.`;
    used.add(e.from).add(e.to);
    annotations.push({ kind: 'arrow', on: from.s.id, t0: from.t, y0: 0.5, t1: to.t, y1: 0.5, text: importEdgeText(e.label), color: '#1c2330', a0: ref(from), a1: ref(to), shape: e.shape, heads: e.heads });
  }
  // WaveDrom writes the letters of the points, except capitals. Where a connector begins or ends they would only be in the way.
  for (const [c, n] of nodes) {
    if (used.has(c) || c !== c.toLowerCase()) continue;
    annotations.push({ kind: 'text', on: n.s.id, t0: n.t, y0: 0.5, t1: n.t, y1: 0.5, text: importText(c), color: '#1c2330', a0: ref(n) });
  }
  return {
    signals: B.signals,
    groups,
    notes,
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
  /** Written lanes, with what is needed to find their cycles again. */
  const lanes = new Map<string, { o: Record<string, unknown>; start: number; period: number; tol: number }>();
  const rows: Array<{ name?: string; lines: Array<Record<string, unknown> | null> }> = [];
  const origin = fig.cycles && Math.abs(fig.cycles.period / period - 1) < 1e-9 ? fig.cycles.origin : 0;

  const lane = (s: TimingSignalDef): Record<string, unknown> | null => {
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
    const o: Record<string, unknown> = {
      name: exportText(s.name),
      wave: w.wave,
      ...(labels.length ? { data: labels } : {}),
      ...(fits && ratio !== 1 ? { period: ratio } : {}),
      ...(phase !== 0 ? { phase } : {}),
    };
    lanes.set(s.id, { o, start: s.timing.delay + grid.origin, period: grid.period, tol: written === s ? 1e-3 : 0.5 });
    return o;
  };

  for (const g of fig.panels) {
    const lines: Array<Record<string, unknown> | null> = [];
    for (const { signalId } of g.traces) {
      const s = signals.find((x) => x.id === signalId);
      if (!s?.style.visible) continue;
      const row = s.kind === 'timing' ? lane(s) : null;
      if (s.kind !== 'timing') skipped.push(s.name);
      if (!row) continue;
      lines.push(...Array<null>(fig.lanes?.[s.id]?.space ?? 0).fill(null), row);
    }
    if (!lines.length) continue;
    rows.push({ ...(g.share && g.name ? { name: exportText(g.name) } : {}), lines });
  }

  // Points on the cycles of a lane get a letter: capitals, which WaveDrom does not write into the lane.
  const free = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'];
  const letters = new Map<string, string>();
  const place = (ref: EdgeRef | undefined, t: number): string | null => {
    const l = ref && lanes.get(ref.signal);
    if (!l) return null;
    const x = (t - l.start) / l.period;
    const i = Math.round(x);
    return i < 0 || i >= (l.o.wave as string).length || Math.abs(x - i) > l.tol ? null : `${ref.signal}|${i}`;
  };
  const letter = (at: string, want?: string): string | undefined => {
    const has = letters.get(at);
    if (has) return has;
    const c = want ?? free[0];
    const k = c === undefined ? -1 : free.indexOf(c);
    if (k < 0) return undefined;
    free.splice(k, 1);
    letters.set(at, c!);
    const [id, i] = at.split('|') as [string, string];
    const { o } = lanes.get(id)!;
    const node = [...((o.node as string | undefined) ?? '').padEnd((o.wave as string).length, '.')];
    node[Number(i)] = c!;
    o.node = node.join('');
    return c;
  };
  const edges: string[] = [];
  let left = 0;
  let fixed = false;
  const texts = (fig.annotations ?? []).filter((a) => a.kind !== 'gap');
  for (const a of texts) {
    // A letter at an edge is a point of its own.
    if (a.kind === 'text') {
      const at = /^[a-z0-9]$/.test(a.text) ? place(a.a0, a.t0) : null;
      if (!at || letters.has(at) || !letter(at, a.text)) left++;
    }
  }
  for (const a of texts) {
    if (a.kind === 'text') continue;
    const from = a.kind === 'arrow' ? place(a.a0, a.t0) : null;
    const to = a.kind === 'arrow' ? place(a.a1, a.t1) : null;
    if (!from || !to || free.length < 2) {
      left++;
      continue;
    }
    const text = annotationText(a);
    if (text !== a.text) fixed = true;
    edges.push(formatEdge({ from: letter(from)!, to: letter(to)!, shape: a.shape ?? '-', heads: a.heads ?? 'end', label: exportEdgeText(text) }));
  }
  if (left) notes.push(`${left} annotation${left === 1 ? ' is' : 's are'} not in the file: only arrows between two edges on the cycles are.`);
  if (fixed) notes.push('Times in arrow texts are written as they are now.');

  const json = (l: Record<string, unknown> | null) =>
    l ? `{ ${Object.entries(l).map(([k, v]) => `${JSON.stringify(k)}: ${Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : JSON.stringify(v)}`).join(', ')} }` : '{}';
  const written = rows.flatMap((r) => (r.name !== undefined ? [`[${JSON.stringify(r.name)},\n${r.lines.map((l) => `      ${json(l)}`).join(',\n')}\n    ]`] : r.lines.map(json)));
  const parts = [`  "signal": [\n${written.map((r) => `    ${r}`).join(',\n')}\n  ]`];
  if (edges.length) parts.push(`  "edge": [\n${edges.map((e) => `    ${JSON.stringify(e)}`).join(',\n')}\n  ]`);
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
