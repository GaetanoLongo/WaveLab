/**
 * WaveJSON: wave strings ("01.x=..z", one character per cycle) ↔ timing segments, used by the shorthand
 * field of timing signals, and reading of whole documents. Characters and their meaning:
 * docs/design/timing-diagrams.md §8.2. The figure is built in src/state/waveJson.ts.
 */

import type { Annotation, Connector, CycleLabels, LaneStyle, TimingSignalDef } from '../model/project';
import type { CycleGrid, TimingParams, TimingSegment } from '../model/signal-defs';
import { parseMath } from '../plot/mathtext';
import { parseRelaxedJson, RelaxedJsonError } from './relaxed-json';
import { mergeEqual } from '../signals/timing';
import { MAX_LABEL, MAX_TIME } from './project-file';

/** Longest wave accepted (cycles). */
export const MAX_CYCLES = 10_000;

export interface ParsedWave {
  segments: TimingSegment[];
  end: number;
  /** Cycles with a gap mark (which goes on like "."). */
  gaps: number[];
  /** Bus cells in the wave. */
  cells: number;
}

/** Without the residue of cycle · period (3 · 1 µs = 2.9999999999999997 µs). */
const clean = (t: number) => Number(t.toPrecision(15)) + 0;

const LEVELS: Record<string, '0' | '1' | 'x' | 'z'> = { '0': '0', '1': '1', x: 'x', z: 'z', h: '1', H: '1', u: '1', l: '0', L: '0', d: '0' };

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
  let clock: string | null = null;
  const gaps: number[] = [];
  let cells = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '.' || ch === '|') {
      if (i === 0) return `The wave cannot start with “${ch}”: there is no state to extend yet.`;
      if (ch === '|') gaps.push(i);
    } else if (/[pPnN]/.test(ch)) clock = ch;
    else {
      clock = null;
      const level = LEVELS[ch];
      if (level) all.push({ t: at(i), state: level, ...(/[HL]/.test(ch) ? { arrow: true } : {}) });
      else if (/[=2-9]/.test(ch)) {
        const label = labels[cells++]?.trim();
        if (label && label.length > MAX_LABEL) return `A cell text is longer than ${MAX_LABEL} characters.`;
        // "2" is the colourless cell, like "=".
        all.push({ t: at(i), state: 'bus', ...(label ? { label } : {}), ...(/[3-9]/.test(ch) ? { fill: ch } : {}) });
      } else return `“${ch}” (character ${i + 1}) is not a wave character. Use 0 1 x z = 2–9 . p n h l.`;
    }
    if (clock) {
      const [a, b] = /p/i.test(clock) ? (['1', '0'] as const) : (['0', '1'] as const);
      all.push({ t: at(i), state: a, ...(/[PN]/.test(clock) ? { arrow: true } : {}) }, { t: at(i + 0.5), state: b });
    }
  }
  for (let i = 0; i < all.length; i++) {
    if (!((all[i + 1]?.t ?? end) > all[i]!.t)) return 'The cycle period is too short for the start time of the lane.';
  }
  return { segments: mergeEqual(all), end, gaps, cells };
}

/**
 * The wave and cell texts of a lane whose transitions all lie on the cycle grid (half cycles for clocks),
 * or null if the shorthand cannot express it. Edges with an arrow are written P N H L, also those that have it
 * from `arrows`, the lane's setting for all edges of a direction. `gaps`: cycles with a gap mark.
 */
export function formatWave(p: Pick<TimingParams, 'segments' | 'end'>, grid: CycleGrid, arrows?: LaneStyle['arrows'], gaps: readonly number[] = []): { wave: string; labels: string[] } | null {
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

  const marked = new Set(gaps);
  const all = arrows === 'rise' ? '1' : arrows === 'fall' ? '0' : null;
  let wave = '';
  let clock: string | null = null;
  let now: TimingSegment['state'] = 'x';
  for (let i = 0; i < cycles; i++) {
    const s = starts.get(2 * i);
    const mid = starts.get(2 * i + 1);
    const before = now;
    if (s) now = s.state;
    const go = marked.has(i) ? '|' : '.';
    if (mid) {
      let c: string | null = now === '1' && mid.state === '0' ? 'p' : now === '0' && mid.state === '1' ? 'n' : null;
      // P and N have an arrow at the start of the cycle only.
      if (!c || mid.arrow) return null;
      // Where the state just goes on there is no edge, so the case is free: take that of the next cycle.
      const goesOn = !s && clock?.toLowerCase() === c;
      const edge = s ?? starts.get(2 * i + 2);
      if (goesOn ? clock !== c : edge && (edge.arrow || now === all)) c = c.toUpperCase();
      wave += c === clock ? go : c;
      clock = c;
      now = mid.state;
      continue;
    }
    // After a clock "." would go on ticking, so the level is written out.
    if (!s && !clock) wave += go;
    else if (now === 'bus') wave += s?.fill && /^[3-9]$/.test(s.fill) ? s.fill : '=';
    else if (s?.arrow || (s && now === all && before === (all === '1' ? '0' : '1'))) wave += now === '1' ? 'H' : 'L';
    else wave += now;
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

// --- texts ----------------------------------------------------------------------------

/**
 * A name or cell text of a WaveJSON file as WaveLab label. Such texts are plain ("clk_en"), while in a label "_"
 * and "^" begin a subscript or superscript: they are escaped, except in what is clearly meant as markup
 * ("V_a", "D_{0}", "\omega").
 */
export function importText(s: string): string {
  if (/[_^]\{|\\[A-Za-z_^{}$\\]/.test(s)) return s;
  if (/^[^_^]*[_^][\p{L}\p{N}](?![\p{L}\p{N}])[^_^]*$/u.test(s)) return s;
  return s.replace(/[_^]/g, '\\$&');
}

/** A label as WaveJSON text that `importText` reads back the same: plain where possible, else with its markup. */
export function exportText(label: string): string {
  const plain = label.replace(/\\([_^])/g, '$1');
  for (const s of [plain, label]) if (importText(s) === label) return s;
  // A subscript without braces before more text ("V_grid"): the same label, written with them.
  return parseMath(label).map((r) => (r.shift === 'none' ? r.text.replace(/[\\_^{}$]/g, '\\$&') : `${r.shift === 'sub' ? '_' : '^'}{${r.text}}`)).join('');
}

/** Label of a connector: "tSU" is the customary way to write t_{SU} in a plain text. */
export const importEdgeText = (s: string): string => (/^t[A-Z][A-Za-z0-9]*(?![\w^])/.test(s) ? s.replace(/^t([A-Z][A-Za-z0-9]*)(.*)$/s, (_, i: string, rest: string) => `t_{${i}}${importText(rest)}`) : importText(s));

export function exportEdgeText(label: string): string {
  const s = label.replace(/^t_\{([A-Z][A-Za-z0-9]*)\}/, 't$1');
  const [, head, rest] = /^(t[A-Z][A-Za-z0-9]*)?(.*)$/s.exec(s)!;
  const text = (s !== label ? head : exportText(head ?? '')) + exportText(rest!);
  return importEdgeText(text) === label ? text : exportText(label);
}

export interface WaveEdge {
  from: string;
  to: string;
  shape: Connector;
  heads: NonNullable<Annotation['heads']>;
  label: string;
}

/** An entry of `edge`: "a~>b text"; null if it is not one. */
export function parseEdge(s: string): WaveEdge | null {
  const m = /^\s*(\S)(<)?(-\|-|-\||\|-|-~|~-|-|~)(>)?(\S)(?:\s+([\s\S]*))?$/.exec(s);
  if (!m) return null;
  return { from: m[1]!, to: m[5]!, shape: m[3] as Connector, heads: m[2] ? (m[4] ? 'both' : 'start') : m[4] ? 'end' : 'none', label: (m[6] ?? '').trim() };
}

export const formatEdge = (e: WaveEdge): string => `${e.from}${e.heads === 'both' || e.heads === 'start' ? '<' : ''}${e.shape}${e.heads === 'both' || e.heads === 'end' ? '>' : ''}${e.to}${e.label ? ` ${e.label}` : ''}`;

// --- documents ------------------------------------------------------------------------

export interface WaveLane {
  name: string;
  wave: string;
  /** Cell texts in order. */
  labels: string[];
  /** One character per cycle that names a point for `edge` ("." = none). */
  node: string;
  /** Shift to the left, in cycles. */
  phase: number;
  /** Cycles per wave character. */
  period: number;
}

export interface WaveDoc {
  /** Runs of rows, those of a group with its name. `null` = empty row. */
  blocks: Array<{ name?: string; rows: Array<WaveLane | null> }>;
  head?: CycleLabels;
  foot?: CycleLabels;
  /** Connectors as written, e.g. "a~>b label". */
  edges: string[];
  /** What was read only in part. */
  notes: string[];
}

/** Longest WaveJSON text (characters) and most lanes accepted. */
const MAX_TEXT = 2_000_000;
const MAX_LANES = 500;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Text of a string, a number, or a ['tspan', {…}, …] list (without its formatting). */
function flatText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.slice(typeof v[0] === 'string' && /^(tspan|text)$/.test(v[0]) ? 1 : 0).map(flatText).join('');
  return '';
}

/** Read a WaveJSON document, or say what is wrong with it. */
export function parseWaveJson(text: string): WaveDoc | string {
  if (!text.trim()) return 'Paste a WaveJSON text first, for example { "signal": [{ "name": "clk", "wave": "p..." }] }';
  if (text.length > MAX_TEXT) return 'The text is too long.';
  let doc: unknown;
  try {
    doc = parseRelaxedJson(text);
  } catch (e) {
    if (e instanceof RelaxedJsonError) return `This is not valid JSON. ${e.message}.`;
    throw e;
  }
  if (!isObj(doc)) return 'A WaveJSON text is an object: { "signal": [ … ] }';
  if (doc.signal === undefined && (doc.reg !== undefined || doc.assign !== undefined)) return 'Only timing diagrams (“signal”) can be imported, not register or logic diagrams.';
  if (!Array.isArray(doc.signal)) return 'The list “signal” is missing.';

  const notes = new Set<string>();
  const blocks: WaveDoc['blocks'] = [];
  // Drawn 2× as wide with hscale 2, but WaveDrom does not scale the phase with it (see the arcs reference image).
  const config = isObj(doc.config) ? doc.config : {};
  const hscale = Math.max(1, Math.round(Number(config.hscale)) || 1);
  let lanes = 0;

  const lane = (v: Obj, where: string): WaveLane | null | string => {
    const name = flatText(v.name).trim();
    const own = name ? `“${name}”` : where;
    if (v.wave === undefined || v.wave === '') {
      if (name || v.node !== undefined) notes.add(`${own} has no wave: it becomes an empty row.`);
      return null;
    }
    if (typeof v.wave !== 'string') return `${own}: “wave” must be a text.`;
    const num = (k: 'phase' | 'period', ok: (n: number) => boolean) => {
      const n = v[k] === undefined ? (k === 'phase' ? 0 : 1) : Number(v[k]);
      return Number.isFinite(n) && ok(n) ? n : null;
    };
    const phase = num('phase', () => true);
    if (phase === null) return `${own}: “phase” must be a number.`;
    const period = num('period', (n) => n > 0);
    if (period === null) return `${own}: “period” must be a number greater than 0.`;
    if (v.data !== undefined && typeof v.data !== 'string' && !Array.isArray(v.data)) return `${own}: “data” must be a list or a text.`;
    const labels = Array.isArray(v.data) ? v.data.map(flatText) : typeof v.data === 'string' ? v.data.trim().split(/\s+/) : [];
    if (/[ud]/.test(v.wave)) notes.add('Weak levels (u, d) are drawn as ordinary ones.');
    return { name, wave: v.wave, labels: labels.map(importText), node: typeof v.node === 'string' ? v.node : '', phase: phase / hscale, period };
  };
  const walk = (list: unknown[], name: string | undefined, where: string): string | null => {
    let block: WaveDoc['blocks'][number] | null = null;
    for (const [i, v] of list.entries()) {
      const here = `${where}[${i}]`;
      if (Array.isArray(v)) {
        const own = typeof v[0] === 'string' || typeof v[0] === 'number' ? String(v[0]).trim() : undefined;
        if (name !== undefined) notes.add('Groups inside groups are written side by side.');
        const err = walk(own === undefined ? v : v.slice(1), [name, own].filter(Boolean).join(' · ') || undefined, here);
        if (err) return err;
        block = null;
        continue;
      }
      if (!isObj(v)) return `${here} is not a lane: { "name": …, "wave": … } was expected.`;
      const l = lane(v, here);
      if (typeof l === 'string') return l;
      if (l && ++lanes > MAX_LANES) return `More than ${MAX_LANES} lanes.`;
      if (!block) blocks.push((block = { ...(name ? { name: importText(name) } : {}), rows: [] }));
      block.rows.push(l);
    }
    return null;
  };
  const err = walk(doc.signal, undefined, 'signal');
  if (err) return err;
  if (lanes === 0) return 'The list “signal” has no lane with a wave.';

  const labels = (v: unknown, where: 'head' | 'foot'): CycleLabels | undefined => {
    if (!isObj(v)) return undefined;
    const out: CycleLabels = {};
    const caption = flatText(v.text).trim();
    if (caption) out.text = importText(caption);
    for (const k of ['tick', 'tock', 'every'] as const) {
      if (v[k] === undefined) continue;
      const n = v[k] === '' ? NaN : Number(v[k]);
      if (Number.isSafeInteger(n) && (k !== 'every' || n > 0)) out[k] = n;
      else notes.add(`“${where}.${k}” is left out: only a whole number can be read.`);
    }
    return Object.keys(out).length ? out : undefined;
  };
  const head = labels(doc.head, 'head');
  const foot = labels(doc.foot, 'foot');
  const edges = Array.isArray(doc.edge) ? doc.edge.filter((e): e is string => typeof e === 'string') : [];
  return { blocks, ...(head ? { head } : {}), ...(foot ? { foot } : {}), edges, notes: [...notes] };
}

/** Cycles of a timing signal with a gap mark in a figure. */
export function gapCycles(annotations: readonly Annotation[] | undefined, s: TimingSignalDef, grid: CycleGrid): number[] {
  const cycles = (annotations ?? [])
    .filter((a) => a.kind === 'gap' && a.on === s.id && a.t0 >= s.timing.delay + s.segments[0]!.t && a.t0 < s.timing.delay + s.end)
    .map((a) => Math.floor((a.t0 - s.timing.delay - grid.origin) / grid.period + 1e-6));
  return [...new Set(cycles)].sort((a, b) => a - b);
}
