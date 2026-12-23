/**
 * Editor state: the project document (undoable), the view (not undoable) and
 * transient UI state. Document edits go through `commit`, which records history.
 *
 * Undo/redo stores whole-project snapshots. Immer shares unchanged structure
 * between snapshots, so this stays cheap for documents of this size.
 */

import { current, produce, type Draft } from 'immer';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { defaultGenerator, defaultTimingParams } from '../core/model/defaults';
import { paletteColor } from '../core/model/palette';
import { createsCycle, dependents, directDeps, storedAst } from '../core/model/deps';
import {
  NO_CURSORS,
  type Annotation,
  type Cursors,
  type EdgeRef,
  emptyProject,
  type DerivedSignalDef,
  type Figure,
  type FigureCycles,
  type GridSettings,
  type LaneStyle,
  gridColumns,
  type Panel,
  type GeneratorSignalDef,
  type Project,
  type SavedView,
  type SignalDef,
  type TimingSignalDef,
} from '../core/model/project';
import { ExprError, isLogic, nameToken, parseExpr, print, refsOf, splitAssignment, storedRef, type Node } from '../core/expr/parse';
import type { CycleGrid, GeneratorKind, TimingSegment } from '../core/model/signal-defs';
import { carryOver, formatWave, gapCycles, parseWave, parseWaveJson, rescale, splitData } from '../core/io/wavejson';
import { MAX_LABEL, MAX_TIME } from '../core/io/project-file';
import { clampTransition, mergeEqual, withState } from '../core/signals/timing';
import { laneSetting } from '../core/plot/lanes';
import { anchoredPosition, countFrom, nearestEdge } from '../core/plot/anchors';
import type { Range } from '../core/plot/range';
import { fitTimeRange } from '../core/plot/viewport';
import { rangeOf } from '../core/plot/range';
import { formatSI, siLiteral } from '../core/units/si';
import { buildRectifier, type RectifierConfig } from './rectifier';
import type { SignalSet } from './builder';
import { buildModulation, type ModulationConfig } from './modulation';
import { buildProtocol, type ProtocolConfig } from './protocols';
import { buildPwm, type PwmConfig } from './pwm';
import { buildCsvImport, type CsvImportConfig } from './csvImport';
import { buildWaveImport, gapMark } from './waveJson';
import type { CsvTable } from '../core/io/csv';
import { onBudgetExceeded } from '../core/signals/budget';
import type { AxisStyle, FigureTitle, StyleOverrides } from '../core/plot/layout';
import { phaseForDifference } from '../core/signals/phase';
import { snapPoints, zeroCrossings } from '../core/snap/points';
import { compiled } from './compiled';

export const HISTORY_LIMIT = 200;
/** Consecutive edits with the same key within this time form one undo step. */
export const COALESCE_MS = 800;

export interface ViewState {
  xRange: Range;
  yRanges: Record<string, Range | null>;
  cursors: Cursors;
}

export interface EditorState {
  project: Project;
  /** Project as last saved/opened; `project !== savedProject` means unsaved changes. */
  savedProject: Project;
  past: Project[];
  future: Project[];
  lastEdit: { key: string; at: number } | null;
  selectedId: string | null;
  clipboard: SignalDef | null;
  /** View of the active figure. */
  view: ViewState;
  /** Figure shown in the plot (tabs). */
  activeFigureId: string;
  /** Saved views of the other figures (zoom and cursors are per figure). */
  views: Record<string, ViewState>;
  /** Show all figures as a grid. */
  gridView: boolean;
  /** Short message shown in the status bar (e.g. "Signal is locked"). */
  notice: string | null;
  /** A warning popup the user must dismiss (e.g. a delete that is refused). */
  alert: { title: string; message: string; items?: string[] } | null;
}

export const GENERATOR_LABELS: Record<GeneratorKind, string> = {
  sine: 'Sine',
  cosine: 'Cosine',
  square: 'Square',
  pulse: 'Pulse',
  triangle: 'Triangle',
  sawtooth: 'Sawtooth',
  dc: 'DC',
  exponential: 'Exponential',
  damped: 'Damped sine',
  piecewise: 'Piecewise',
  bits: 'Bits',
  chirp: 'Chirp',
  noise: 'Noise',
  prbs: 'PRBS',
};

function initialState(project = emptyProject()): EditorState {
  return {
    project,
    savedProject: project,
    past: [],
    future: [],
    lastEdit: null,
    selectedId: null,
    clipboard: null,
    view: { xRange: [0, 0.04], yRanges: {}, cursors: NO_CURSORS },
    activeFigureId: project.figures[0]!.id,
    views: {},
    gridView: false,
    notice: null,
    alert: null,
  };
}

export const editor = createStore<EditorState>(() => initialState());

export function useEditor<T>(selector: (s: EditorState) => T): T {
  return useStore(editor, selector);
}

export const isDirty = (s: EditorState) => s.project !== s.savedProject;

/** The figure shown in the plot (re-renders when it or the selection of figures changes). */
export function useActiveFigure(): Figure {
  return useStore(editor, (s) => s.project.figures.find((f) => f.id === s.activeFigureId) ?? s.project.figures[0]!);
}
export const canUndo = (s: EditorState) => s.past.length > 0;
export const canRedo = (s: EditorState) => s.future.length > 0;

// ---------------------------------------------------------------------------
// Helpers

const get = editor.getState;
const set = editor.setState;

let idCounter = 0;
export function newId(prefix = 's'): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** The figure shown in the plot (falls back to the first one). */
export function activeFigure<P extends Project | Draft<Project>>(p: P, id = get().activeFigureId): P['figures'][number] {
  return (p.figures.find((f) => f.id === id) ?? p.figures[0]!) as P['figures'][number];
}

/** Group that receives new signals: the selected signal's group, else the last group. */
function targetGroup(fig: Draft<Figure>) {
  const sel = get().selectedId;
  return fig.panels.find((g) => g.traces.some((t) => t.signalId === sel)) ?? fig.panels[fig.panels.length - 1]!;
}

/** Signals of a figure in display order (groups in order, then their members). */
export function orderedSignals(p: Project, figId?: string): SignalDef[] {
  const byId = new Map(p.signals.map((s) => [s.id, s]));
  return activeFigure(p, figId ?? get().activeFigureId)
    .panels.flatMap((g) => g.traces)
    .map((t) => byId.get(t.signalId))
    .filter((s): s is SignalDef => s !== undefined);
}

/** Groups of a figure with their (existing) signals. */
export function figureGroups(p: Project, figId?: string): Array<{ group: Panel; signals: SignalDef[] }> {
  const byId = new Map(p.signals.map((s) => [s.id, s]));
  return activeFigure(p, figId ?? get().activeFigureId).panels.map((group) => ({
    group,
    signals: group.traces.map((t) => byId.get(t.signalId)).filter((s): s is SignalDef => s !== undefined),
  }));
}

function groupName(fig: Figure | Draft<Figure>): string {
  const names = new Set(fig.panels.map((g) => g.name));
  for (let i = 1; ; i++) if (!names.has(`Group ${i}`)) return `Group ${i}`;
}

function defaultView(p: Project, figId: string): ViewState {
  const visible = orderedSignals(p, figId).filter((s) => s.style.visible);
  return { xRange: visible.length ? fitTimeRange(visible.map((s) => compiled(s, p))) : [0, 0.04], yRanges: {}, cursors: NO_CURSORS };
}

export function findSignal(p: Project, id: string | null): SignalDef | undefined {
  return id ? p.signals.find((s) => s.id === id) : undefined;
}

/**
 * Why `name` cannot be used for signal `id` (null if it can): names must be non-empty,
 * unique (expressions refer to signals by name) and free of “]” (names are written in
 * brackets inside expressions).
 */
export function signalNameError(p: Project, id: string, name: string): string | null {
  const n = name.trim();
  if (!n) return 'A signal name cannot be empty.';
  if (n.includes(']')) return 'Signal names cannot contain “]”.';
  if (p.signals.some((s) => s.id !== id && s.name === n)) return `Another signal is already called “${n}”.`;
  return null;
}

/**
 * Replace the signals shown in `panels` by independent copies (new ids and names), together with
 * the signals they depend on, and rewrite the expressions of the copies to use the copies.
 * Returns the new id of each copied signal.
 */
function copySignalsInto(d: Draft<Project>, panels: Panel[]): Map<string, string> {
  const byId = new Map(d.signals.map((x) => [x.id, x as SignalDef]));
  const map = new Map<string, string>();
  const order: SignalDef[] = [];
  const visit = (sid: string) => {
    if (map.has(sid)) return;
    const def = byId.get(sid);
    if (!def) return;
    map.set(sid, newId());
    for (const dep of directDeps(def)) visit(dep);
    order.push(def);
  };
  for (const g of panels) for (const t of g.traces) visit(t.signalId);
  const taken = new Set(d.signals.map((x) => x.name));
  for (const def of order) {
    const copy = structuredClone(current(def as SignalDef)) as SignalDef;
    copy.id = map.get(def.id)!;
    let name = `${def.name} copy`;
    for (let k = 2; taken.has(name); k++) name = `${def.name} copy ${k}`;
    taken.add(name);
    copy.name = name;
    copy.locked = false;
    if (copy.kind === 'derived') {
      const ast = storedAst(copy.expr);
      if (ast) copy.expr = print(ast, (rid) => `#{${map.get(rid) ?? rid}}`);
    }
    d.signals.push(copy);
  }
  for (const g of panels) for (const t of g.traces) t.signalId = map.get(t.signalId) ?? t.signalId;
  return map;
}

/** Drop a signal's lane setting from a figure it no longer belongs to. */
function dropLane(fig: Draft<Figure>, signalId: string): void {
  if (!fig.lanes) return;
  delete fig.lanes[signalId];
  if (Object.keys(fig.lanes).length === 0) delete fig.lanes;
}

/** Remove the gap marks of a signal: they are part of its lane. */
function dropGaps(fig: Draft<Figure>, signalId: string): void {
  if (fig.annotations?.some((a) => a.kind === 'gap' && a.on === signalId)) fig.annotations = fig.annotations.filter((a) => a.kind !== 'gap' || a.on !== signalId);
}

/** Empty figure that looks like `cur`, with the next free name. */
function blankFigure(d: Draft<Project>, cur: Figure, id: string): Figure {
  const names = new Set(d.figures.map((f) => f.name));
  let n = d.figures.length + 1;
  while (names.has(`Figure ${n}`)) n++;
  return {
    id,
    name: `Figure ${n}`,
    mode: cur.mode,
    panels: [{ id: newId('g'), traces: [], yAxis: { auto: true, min: -1, max: 1, title: '' } }],
    xAxis: { auto: true, min: 0, max: 0.04, title: 'Time' },
    stylePreset: cur.stylePreset,
    showLegend: true,
    ...(cur.style ? { style: structuredClone(cur.style) } : {}),
  };
}

/** Merge lane settings of a signal into a figure. `start` = its setting without an entry. */
function patchLane(fig: Draft<Figure>, signalId: string, patch: Partial<LaneStyle>, start: LaneStyle): void {
  const next: LaneStyle = { ...(fig.lanes?.[signalId] ?? start), ...patch };
  for (const k of Object.keys(next) as Array<keyof LaneStyle>) if (next[k] === undefined) delete next[k];
  (fig.lanes ??= {})[signalId] = next;
}

/** Cycle grid of a timing signal; one that has none counts microseconds from its first segment. */
export const timingGrid = (s: TimingSignalDef): CycleGrid => s.grid ?? { period: 1e-6, origin: s.segments[0]!.t };

/**
 * Arrows of a lane whose wave was typed, from P N H L. The lane's setting for all edges of a direction stays as long
 * as the wave has all of those arrows (the edges then need none of their own); otherwise the typed ones replace it.
 */
function typedArrows(segments: TimingSegment[], old: readonly TimingSegment[], grid: CycleGrid, all: LaneStyle['arrows']): { segments: TimingSegment[]; all: LaneStyle['arrows'] } {
  if (!all) return { segments, all };
  const to = all === 'rise' ? '1' : '0';
  const from = all === 'rise' ? '0' : '1';
  const edge = (i: number) => segments[i]!.state === to && segments[i - 1]?.state === from;
  const whole = (s: TimingSegment) => Math.abs(((s.t - grid.origin) / grid.period) % 1) < 1e-6 || Math.abs(((s.t - grid.origin) / grid.period) % 1) > 1 - 1e-6;
  if (segments.some((s, i) => edge(i) && whole(s) && !s.arrow)) return { segments, all: undefined };
  return {
    all,
    segments: segments.map((s, i) => {
      // The start of a clock is written P as well, although the lane's setting draws no arrow there.
      if (!s.arrow || !(edge(i) || (i === 0 && s.state === to && !old[0]?.arrow))) return s;
      const { arrow: _a, ...rest } = s;
      return rest;
    }),
  };
}

/** Largest 1-2-5 number not above x. */
function step125(x: number): number {
  const e = Math.floor(Math.log10(x));
  const m = x / 10 ** e;
  return Number(`${m >= 5 ? 5 : m >= 2 ? 2 : 1}e${e}`);
}

/** Bit time of a bit-sequence or PRBS signal (cycle period of a timing signal), or of the first such input behind an expression. */
export function bitTimeOf(p: Project, s: SignalDef, seen = new Set<string>()): number | undefined {
  if (seen.has(s.id)) return undefined;
  seen.add(s.id);
  if (s.kind === 'generator') return s.generator === 'bits' || s.generator === 'prbs' ? s.params.bitTime : undefined;
  if (s.kind === 'timing') return s.grid?.period;
  for (const id of directDeps(s)) {
    const d = p.signals.find((x) => x.id === id);
    const bt = d && bitTimeOf(p, d, seen);
    if (bt !== undefined) return bt;
  }
  return undefined;
}

function setLabel(g: Draft<TimingSegment>, text: string): void {
  if (text) g.label = text;
  else delete g.label;
}

/** Why sorted segments ending at `end` cannot be used (null if they can). */
function segmentsError(segments: readonly TimingSegment[], end: number): string | null {
  if (segments.length === 0) return 'A timing lane needs at least one segment.';
  if (segments.some((g, i) => i > 0 && !(g.t > segments[i - 1]!.t))) return 'Two segments cannot start at the same time.';
  if (!(end > segments[segments.length - 1]!.t)) return 'The last segment must start before the end of the lane.';
  if (Math.abs(end) > MAX_TIME || Math.abs(segments[0]!.t) > MAX_TIME) return `Times must stay within ±${MAX_TIME.toLocaleString('en')} s.`;
  return null;
}

function uniqueName(p: Project, base: string): string {
  const names = new Set(p.signals.map((s) => s.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}

function nextColor(p: Project): string {
  const used = new Set(p.signals.map((s) => s.style.color.toLowerCase()));
  for (let i = 0; i < 8; i++) if (!used.has(paletteColor(i).toLowerCase())) return paletteColor(i);
  return paletteColor(p.signals.length);
}

/** After undo/redo the active figure may no longer exist: fall back to the first one. */
function validFigure(p: Project, s: EditorState): Partial<EditorState> {
  if (p.figures.some((f) => f.id === s.activeFigureId)) return {};
  const id = p.figures[0]!.id;
  return { activeFigureId: id, view: s.views[id] ?? defaultView(p, id) };
}

/** Negation that never produces −0 (which would display as "-0"). */
const neg = (x: number) => (x === 0 ? 0 : -x);

function notify(msg: string) {
  set({ notice: msg });
}

/**
 * Apply an undoable change to the project. Changes producing no difference are ignored.
 * `key`: edits with the same key in quick succession merge into one undo step.
 */
/** Signal and counting origin for the anchors of annotations. */
export function anchorSource(p: Project, id: string) {
  const def = findSignal(p, id);
  if (!def) return undefined;
  const signal = compiled(def, p);
  return { signal, base: countFrom(def, signal) };
}

/**
 * Move the annotations that are attached to edges to where those edges are now. Their times are stored, so
 * drawing needs no signals, and an annotation whose edge has gone stays where it was.
 */
function syncAnchors(p: Project): Project {
  const moved = p.figures.flatMap((f, i) =>
    (f.annotations ?? []).flatMap((a, k) => {
      const patch = a.a0 || a.a1 ? anchoredPosition(a, (id) => anchorSource(p, id)) : null;
      return patch ? [{ i, k, patch }] : [];
    }),
  );
  if (!moved.length) return p;
  return produce(p, (d) => {
    for (const { i, k, patch } of moved) Object.assign(d.figures[i]!.annotations![k]!, patch);
  });
}

export function commit(recipe: (d: Draft<Project>) => void, key?: string): void {
  const s = get();
  const edited = produce(s.project, recipe);
  if (edited === s.project) return;
  const next = syncAnchors(edited);
  const now = Date.now();
  // Keys starting with "drag:" belong to one pointer gesture and always merge.
  const merge =
    key !== undefined &&
    s.lastEdit?.key === key &&
    (key.startsWith('drag:') || now - s.lastEdit.at < COALESCE_MS);
  set({
    project: next,
    past: merge ? s.past : [...s.past, s.project].slice(-HISTORY_LIMIT),
    future: [],
    lastEdit: key !== undefined ? { key, at: now } : null,
    notice: null,
  });
}

// ---------------------------------------------------------------------------
// Actions

export type AlignKind = 'rise' | 'fall' | 'max' | 'min' | 'zero-up';

export const ALIGN_LABELS: Record<AlignKind, string> = {
  rise: 'rising edges',
  fall: 'falling edges',
  max: 'positive peaks',
  min: 'negative peaks',
  'zero-up': 'rising zero crossings',
};

function alignPoints(s: ReturnType<typeof compiled>, kind: AlignKind, t0: number, t1: number): number[] {
  if (kind === 'zero-up') return zeroCrossings(s, t0, t1).filter((z) => z.rising).map((z) => z.t);
  const pts = snapPoints(s, t0, t1, { edges: true, zeros: false, peaks: true, cycles: false });
  const label = { rise: 'Rising edge', fall: 'Falling edge', max: 'Positive peak', min: 'Negative peak' }[kind];
  return pts.filter((p) => p.label === label).map((p) => p.t);
}

export const actions = {
  undo() {
    const s = get();
    const prev = s.past[s.past.length - 1];
    if (!prev) return;
    set({
      project: prev,
      past: s.past.slice(0, -1),
      future: [s.project, ...s.future],
      lastEdit: null,
      selectedId: findSignal(prev, s.selectedId) ? s.selectedId : null,
      ...validFigure(prev, s),
    });
  },

  redo() {
    const s = get();
    const next = s.future[0];
    if (!next) return;
    set({
      project: next,
      past: [...s.past, s.project],
      future: s.future.slice(1),
      lastEdit: null,
      selectedId: findSignal(next, s.selectedId) ? s.selectedId : null,
      ...validFigure(next, s),
    });
  },

  newProject() {
    set(initialState());
  },

  /** Replace the whole document (Open) — clears history; restores the saved view if any. */
  loadProject(project: Project, view?: SavedView) {
    project = syncAnchors(project);
    set(initialState(project));
    const toView = (v: { xRange: [number, number]; yRanges: Record<string, [number, number]>; cursors?: Cursors }): ViewState => ({
      xRange: v.xRange,
      yRanges: { ...v.yRanges },
      cursors: v.cursors ?? NO_CURSORS,
    });
    const active = view?.activeFigure && project.figures.some((f) => f.id === view.activeFigure) ? view.activeFigure : project.figures[0]!.id;
    const views: Record<string, ViewState> = {};
    for (const [id, v] of Object.entries(view?.byFigure ?? {})) if (id !== active) views[id] = toView(v);
    set({ activeFigureId: active, views, gridView: !!view?.gridView && project.figures.length > 1 });
    if (view) set({ view: toView(view) });
    else actions.fitAll();
  },

  /** Current view in the serializable form stored in project files. */
  savedView(): SavedView {
    const v = get().view;
    const yRanges: Record<string, [number, number]> = {};
    for (const [k, r] of Object.entries(v.yRanges)) if (r) yRanges[k] = [r[0], r[1]];
    const pack = (w: ViewState) => {
      const yr: Record<string, [number, number]> = {};
      for (const [k, r] of Object.entries(w.yRanges)) if (r) yr[k] = [r[0], r[1]];
      const c = w.cursors;
      const any = c.t.some((x) => x !== null) || c.y.some((x) => x !== null) || c.target !== null;
      return { xRange: [w.xRange[0], w.xRange[1]] as [number, number], yRanges: yr, ...(any ? { cursors: c } : {}) };
    };
    const st = get();
    const others = Object.entries(st.views).filter(([id]) => id !== st.activeFigureId && st.project.figures.some((f) => f.id === id));
    return {
      ...pack(v),
      yRanges,
      ...(st.project.figures.length > 1 ? { activeFigure: st.activeFigureId } : {}),
      ...(st.gridView && st.project.figures.length > 1 ? { gridView: true } : {}),
      ...(others.length ? { byFigure: Object.fromEntries(others.map(([id, w]) => [id, pack(w)])) } : {}),
    };
  },

  setStylePreset(id: string) {
    commit((d) => {
      activeFigure(d).stylePreset = id;
    });
  },

  /** Merge style overrides (undefined values remove an override). */
  setStyle(patch: StyleOverrides, key?: string) {
    commit((d) => {
      const fig = activeFigure(d);
      const next: Record<string, unknown> = { ...(fig.style ?? {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k];
        else next[k] = v;
      }
      fig.style = next as StyleOverrides;
    }, key);
  },

  resetStyle() {
    commit((d) => {
      delete activeFigure(d).style;
    });
  },

  /** Add an annotation to the active figure; returns its id. */
  addAnnotation(a: Omit<Annotation, 'id'>): string {
    const id = newId('a');
    commit((d) => {
      const fig = activeFigure(d);
      (fig.annotations ??= []).push({ ...a, id });
    });
    return id;
  },

  /** Change an annotation of the active figure (drags coalesce with a `drag:` key). */
  updateAnnotation(id: string, patch: Partial<Omit<Annotation, 'id'>>, key?: string) {
    commit((d) => {
      const a = activeFigure(d).annotations?.find((x) => x.id === id);
      if (!a) return;
      Object.assign(a, patch);
      for (const k of ['a0', 'a1', 'shape', 'heads'] as const) if (a[k] === undefined) delete a[k];
    }, key);
  },

  /** Attach one end of an annotation to the edge of a signal that is nearest to it, or detach it (null). */
  attachEnd(id: string, end: 'a0' | 'a1', signalId: string | null) {
    const p = get().project;
    const a = activeFigure(p).annotations?.find((x) => x.id === id);
    if (!a) return;
    const src = signalId === null ? undefined : anchorSource(p, signalId);
    if (!src) return actions.updateAnnotation(id, { [end]: undefined });
    const t = end === 'a0' ? a.t0 : a.t1;
    const [x0, x1] = get().view.xRange;
    let e: ReturnType<typeof nearestEdge> = null;
    // Closer edges first: a dense signal has too many in the whole view.
    for (let w = (x1 - x0) / 1024; !e && w <= 4 * (x1 - x0); w *= 4) e = nearestEdge(src.signal, t, w, src.base);
    actions.updateAnnotation(id, { [end]: { signal: signalId!, dir: e?.dir ?? 'any', index: e?.index ?? null } });
  },

  /**
   * Attach the ends of an annotation to the edges nearest to them, among the shown signals of the figure and at most
   * `tol` seconds away (its own signal wins a tie). Ends without such an edge stay free.
   */
  attachAnnotation(id: string, tol: number) {
    const p = get().project;
    const fig = activeFigure(p);
    const a = fig.annotations?.find((x) => x.id === id);
    if (!a || a.kind === 'gap') return;
    const sigs = orderedSignals(p, fig.id).filter((s) => s.style.visible);
    sigs.sort((x, y) => Number(y.id === a.on) - Number(x.id === a.on));
    const nearest = (t: number): EdgeRef | undefined => {
      let best: { ref: EdgeRef; d: number } | undefined;
      for (const s of sigs) {
        const src = anchorSource(p, s.id)!;
        const e = nearestEdge(src.signal, t, tol, src.base);
        if (e && (!best || Math.abs(e.t - t) < best.d - 1e-3 * tol)) best = { ref: { signal: s.id, dir: e.dir, index: e.index }, d: Math.abs(e.t - t) };
      }
      return best?.ref;
    };
    const a0 = nearest(a.t0);
    const a1 = a.kind === 'arrow' || a.kind === 'dim-t' ? nearest(a.t1) : undefined;
    if (!a0 && !a1) return notify('No edge near the ends of this annotation.');
    actions.updateAnnotation(id, { ...(a0 ? { a0 } : {}), ...(a1 ? { a1 } : {}) });
  },

  deleteAnnotation(id: string) {
    commit((d) => {
      const fig = activeFigure(d);
      fig.annotations = (fig.annotations ?? []).filter((x) => x.id !== id);
    });
  },

  /**
   * Dimension marker from the cursors: Δt between time cursors 1–2 (drawn at 85 % of the
   * measured signal's range), or ΔV between level cursors A–B (at time cursor 1 or the view centre).
   */
  dimensionFromCursors(kind: 'dim-t' | 'dim-y', yLevel: number): string | null {
    const st = get();
    const c = st.view.cursors;
    const on = c.target ?? st.selectedId ?? null;
    if (kind === 'dim-t') {
      const [t0, t1] = c.t;
      if (t0 == null || t1 == null) return null;
      return actions.addAnnotation({ kind, on, t0, t1, y0: yLevel, y1: yLevel, text: '', color: '#1c2330' });
    }
    const [y0, y1] = c.y;
    if (y0 == null || y1 == null) return null;
    const t = c.t[0] ?? (st.view.xRange[0] + st.view.xRange[1]) / 2;
    return actions.addAnnotation({ kind, on, t0: t, t1: t, y0, y1, text: '', color: '#1c2330' });
  },

  /** Set or patch the title of the active figure (an empty text draws nothing but keeps the font choices). */
  setFigureTitle(patch: Partial<FigureTitle>, key?: string) {
    commit((d) => {
      const fig = activeFigure(d);
      const t: FigureTitle = { ...(fig.title ?? { text: '' }), ...patch };
      for (const k of Object.keys(t) as Array<keyof FigureTitle>) if (t[k] === undefined) delete t[k];
      fig.title = t;
    }, key);
  },

  /** Merge axis options for the time axis ('x') or a panel id. */
  setAxisStyle(axis: string, patch: AxisStyle) {
    commit((d) => {
      const fig = activeFigure(d);
      const axes = (fig.axes ??= {});
      if (axis === 'x') axes.x = { ...(axes.x ?? {}), ...patch };
      else {
        axes.y ??= {};
        axes.y[axis] = { ...(axes.y[axis] ?? {}), ...patch };
      }
    });
  },

  setShowLegend(show: boolean) {
    commit((d) => {
      activeFigure(d).showLegend = show;
    });
  },

  markSaved() {
    set({ savedProject: get().project });
  },

  renameProject(name: string) {
    commit((d) => {
      d.name = name.trim() || 'Untitled';
    });
  },

  setMode(mode: 'overlay' | 'stacked') {
    commit((d) => {
      activeFigure(d).mode = mode;
    });
  },

  /** Draw a signal of the active figure as a timing lane (merges into its lane settings), or as its ordinary trace. */
  setLane(signalId: string, patch: Partial<LaneStyle>) {
    const p = get().project;
    const sig = findSignal(p, signalId);
    // A timing signal is a lane without any entry, so its ordinary trace has to be asked for explicitly.
    const start = (sig?.kind === 'timing' && laneSetting({}, signalId, compiled(sig, p))) || { display: 'logic' as const };
    commit((d) => {
      const fig = activeFigure(d);
      if (!fig.panels.some((g) => g.traces.some((t) => t.signalId === signalId))) return;
      if (patch.display === 'analog' && sig?.kind !== 'timing') return dropLane(fig, signalId);
      patchLane(fig, signalId, patch, start);
    });
    if (patch.display && patch.display !== 'analog' && activeFigure(get().project).mode === 'overlay') notify('Lanes are drawn in stacked mode: switch this figure to Stacked to see it.');
  },

  select(id: string | null) {
    set({ selectedId: id, notice: null });
  },

  /** Add a generator signal; `customize` adjusts the definition (presets) in the same undo step. */
  addSignal(kind: GeneratorKind, customize?: (def: GeneratorSignalDef) => void, name?: string) {
    const p = get().project;
    const first = p.signals.length === 0;
    const def: GeneratorSignalDef = {
      id: newId(),
      name: uniqueName(p, name ?? GENERATOR_LABELS[kind]),
      unit: 'V',
      locked: false,
      style: { color: nextColor(p), lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
      kind: 'generator',
      ...defaultGenerator(kind),
    };
    customize?.(def);
    commit((d) => {
      d.signals.push(def);
      targetGroup(activeFigure(d)).traces.push({ signalId: def.id });
    });
    set({ selectedId: def.id });
    if (first) actions.fitAll();
    return def.id;
  },

  /**
   * Add an empty timing lane; `stacked` switches the figure to stacked mode in the same undo step.
   * Its cycle is that of the figure's last timing lane, else about a tenth of the view, or 1 µs in an empty figure.
   */
  addTimingSignal(stacked = false): string {
    const p = get().project;
    const first = p.signals.length === 0;
    const [a, b] = get().view.xRange;
    const shown = orderedSignals(p);
    const beside = shown.filter((s) => s.kind === 'timing').pop();
    const def: TimingSignalDef = {
      id: newId(),
      name: uniqueName(p, 'Lane'),
      unit: '',
      locked: false,
      style: { color: nextColor(p), lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
      kind: 'timing',
      timing: { delay: 0 },
      ...defaultTimingParams(beside ? timingGrid(beside).period : shown.length === 0 ? 1e-6 : step125((b - a) / 10)),
    };
    commit((d) => {
      d.signals.push(def);
      const fig = activeFigure(d);
      targetGroup(fig).traces.push({ signalId: def.id });
      if (stacked) fig.mode = 'stacked';
    });
    set({ selectedId: def.id });
    if (first || shown.length === 0) actions.fitAll();
    return def.id;
  },

  /** Edit a timing signal (no-op for the other kinds). */
  updateTiming(id: string, recipe: (s: Draft<TimingSignalDef>) => void, key?: string) {
    actions.updateSignal(id, (s) => void (s.kind === 'timing' && recipe(s)), key);
  },

  /**
   * Replace the states of a timing signal by a wave in WaveJSON shorthand. The bus cells keep their texts
   * and values in order. "|" sets the gap marks of the lane in this figure, P N H L the arrows of their edges.
   * Returns a message if the wave cannot be read.
   */
  setWave(id: string, wave: string): string | null {
    const sig = findSignal(get().project, id);
    if (sig?.kind !== 'timing') return 'Not a timing signal.';
    if (sig.locked) return `“${sig.name}” is locked — unlock it to edit.`;
    const grid = timingGrid(sig);
    const texts = sig.segments.filter((s) => s.state === 'bus').map((s) => s.label ?? '');
    const w = parseWave(wave, texts, grid);
    if (typeof w === 'string') return w;
    const fig = activeFigure(get().project);
    const lane = laneSetting(fig, id, compiled(sig, get().project));
    const arrows = typedArrows(carryOver(sig.segments, w.segments, grid.period), sig.segments, grid, lane?.arrows);
    const gaps = gapCycles(fig.annotations, sig, grid);
    commit((d) => {
      const s = d.signals.find((x) => x.id === id);
      if (s?.kind !== 'timing') return;
      Object.assign(s, { segments: arrows.segments, end: w.end, grid });
      const f = activeFigure(d);
      if (arrows.all !== lane?.arrows) patchLane(f, id, { arrows: arrows.all }, { display: w.cells ? 'bus' : 'logic' });
      // Marks of cycles that still have one stay where they are.
      const gone = (a: Annotation) => a.kind === 'gap' && a.on === id && !gapCycles([a], sig, grid).some((c) => w.gaps.includes(c));
      if (f.annotations?.some(gone)) f.annotations = f.annotations.filter((a) => !gone(a));
      const fresh = w.gaps.filter((c) => !gaps.includes(c));
      if (fresh.length) (f.annotations ??= []).push(...fresh.map((c) => ({ ...gapMark(sig, grid, c), id: newId('a') })));
    });
    return null;
  },

  /** Texts of the bus cells in order, typed in one line (see `splitData`). Returns a message if they cannot be used. */
  setCellTexts(id: string, text: string): string | null {
    const sig = findSignal(get().project, id);
    if (sig?.kind !== 'timing') return 'Not a timing signal.';
    const texts = splitData(text);
    if (texts.some((x) => x.length > MAX_LABEL)) return `A cell text is longer than ${MAX_LABEL} characters.`;
    const cells = sig.segments.filter((s) => s.state === 'bus').length;
    actions.updateTiming(id, (s) => {
      let k = 0;
      for (const g of s.segments) if (g.state === 'bus') setLabel(g, texts[k++] ?? '');
    });
    if (texts.length > cells) notify(`${texts.length - cells} text(s) left out: the wave has ${cells} bus cell(s).`);
    return null;
  },

  /** Change the cycle period. A lane that lies on its cycle grid is stretched with it, otherwise its times stay. */
  setCyclePeriod(id: string, period: number): string | null {
    const sig = findSignal(get().project, id);
    if (sig?.kind !== 'timing') return 'Not a timing signal.';
    const grid = timingGrid(sig);
    const stretch = !!formatWave(sig, grid);
    const next = stretch ? rescale(sig, grid, period) : { segments: sig.segments, end: sig.end };
    const err = segmentsError(next.segments, next.end);
    if (err) return err;
    if (sig.locked) return `“${sig.name}” is locked — unlock it to edit.`;
    commit((d) => {
      const s = d.signals.find((x) => x.id === id);
      if (s?.kind !== 'timing') return;
      Object.assign(s, next, { grid: { ...grid, period } });
      // The gap marks stay in their cycles.
      const start = s.timing.delay + grid.origin;
      if (stretch) for (const f of d.figures) for (const a of f.annotations ?? []) if (a.kind === 'gap' && a.on === id) a.t0 = a.t1 = start + ((a.t0 - start) / grid.period) * period;
    });
    return null;
  },

  /** Replace the segment table; it is sorted by time first. Returns a message if the times do not work out. */
  setSegments(id: string, segments: TimingSegment[], end?: number): string | null {
    const sig = findSignal(get().project, id);
    if (sig?.kind !== 'timing') return 'Not a timing signal.';
    const sorted = [...segments].sort((a, b) => a.t - b.t);
    const err = segmentsError(sorted, end ?? sig.end);
    if (err) return err;
    actions.updateTiming(id, (s) => void Object.assign(s, { segments: sorted, end: end ?? sig.end }));
    return null;
  },

  /** Move the transition into segment `index` to global time `t`, between its neighbours. */
  moveTransition(id: string, index: number, t: number, key?: string) {
    actions.updateTiming(id, (s) => {
      const g = s.segments[index];
      if (g && index > 0) g.t = clampTransition(s, index, t - s.timing.delay);
    }, key);
  },

  setSegmentState(id: string, index: number, state: TimingSegment['state']) {
    actions.updateTiming(id, (s) => {
      if (!s.segments[index] || s.segments[index]!.state === state) return;
      s.segments = mergeEqual(s.segments.map((g, i) => (i === index ? withState(current(g), state) : g)));
    });
  },

  /** Arrowhead on the edge that starts segment `index` (levels only). */
  setSegmentArrow(id: string, index: number, on: boolean) {
    actions.updateTiming(id, (s) => {
      const g = s.segments[index];
      if (!g || (g.state !== '0' && g.state !== '1')) return;
      if (on) g.arrow = true;
      else delete g.arrow;
    });
  },

  setSegmentLabel(id: string, index: number, label: string) {
    const text = label.trim();
    if (text.length > MAX_LABEL) return notify(`A cell text can have at most ${MAX_LABEL} characters.`);
    actions.updateTiming(id, (s) => void (s.segments[index] && setLabel(s.segments[index]!, text)));
  },

  /** Insert a copy of `src` right after `afterId` (or at the end). */
  insertCopy(src: SignalDef, afterId?: string) {
    const p = get().project;
    const copy: SignalDef = {
      ...structuredClone(src),
      id: newId(),
      name: uniqueName(p, `${src.name} copy`),
      locked: false,
    };
    copy.style.color = nextColor(p);
    commit((d) => {
      d.signals.push(copy);
      const fig = activeFigure(d);
      const g = fig.panels.find((x) => x.traces.some((t) => t.signalId === afterId)) ?? fig.panels[fig.panels.length - 1]!;
      const idx = afterId ? g.traces.findIndex((t) => t.signalId === afterId) : -1;
      g.traces.splice(idx >= 0 ? idx + 1 : g.traces.length, 0, { signalId: copy.id });
    });
    set({ selectedId: copy.id });
    return copy.id;
  },

  duplicate(id = get().selectedId) {
    const src = findSignal(get().project, id);
    if (src) actions.insertCopy(src, src.id);
  },

  copy(id = get().selectedId) {
    const src = findSignal(get().project, id);
    if (src) set({ clipboard: structuredClone(src), notice: `Copied “${src.name}”` });
  },

  paste() {
    const clip = get().clipboard;
    if (clip) actions.insertCopy(clip, get().selectedId ?? undefined);
  },

  deleteSignal(id = get().selectedId) {
    const p = get().project;
    const sig = findSignal(p, id);
    if (!sig) return;
    if (sig.locked) {
      set({ alert: { title: 'Cannot delete this waveform', message: `“${sig.name}” is locked. Unlock it first, then try again.` } });
      return;
    }
    const users = dependents(p, sig.id);
    if (users.length > 0) {
      set({
        alert: {
          title: 'Cannot delete this waveform',
          message: `“${sig.name}” is used by ${users.length === 1 ? 'another waveform' : `${users.length} other waveforms`}. Delete them, or edit them so they no longer use it, then try again:`,
          items: users.map((u) => u.name),
        },
      });
      return;
    }
    const ord = orderedSignals(p);
    const idx = ord.findIndex((s) => s.id === sig.id);
    commit((d) => {
      d.signals = d.signals.filter((s) => s.id !== sig.id);
      for (const fig of d.figures) {
        for (const panel of fig.panels) panel.traces = panel.traces.filter((t) => t.signalId !== sig.id);
        dropGaps(fig, sig.id);
        // Annotations placed on this signal's panel fall back to the first panel.
        for (const a of fig.annotations ?? []) {
          if (a.on === sig.id) a.on = null;
          // Attached ones stay at their last place.
          if (a.a0?.signal === sig.id) delete a.a0;
          if (a.a1?.signal === sig.id) delete a.a1;
        }
        dropLane(fig, sig.id);
      }
    });
    const remaining = ord.filter((s) => s.id !== sig.id);
    if (get().selectedId === sig.id || findSignal(get().project, get().selectedId) === undefined) {
      set({ selectedId: remaining[Math.min(idx, remaining.length - 1)]?.id ?? null });
    }
  },

  /**
   * Edit a signal. Locked signals reject edits unless `allowLocked` (used for the
   * lock and visibility toggles, which must work on locked signals).
   */
  updateSignal(id: string, recipe: (s: Draft<SignalDef>) => void, key?: string, allowLocked = false) {
    const sig = findSignal(get().project, id);
    if (!sig) return;
    if (sig.locked && !allowLocked) {
      notify(`“${sig.name}” is locked — unlock it to edit.`);
      return;
    }
    commit((d) => {
      const s = d.signals.find((x) => x.id === id);
      if (s) recipe(s);
    }, key);
  },

  toggleVisible(id: string) {
    actions.updateSignal(id, (s) => void (s.style.visible = !s.style.visible), undefined, true);
  },

  toggleLock(id: string) {
    actions.updateSignal(id, (s) => void (s.locked = !s.locked), undefined, true);
  },

  /** Mirror the waveform around zero (y → −y) by transforming its parameters. */
  invert(id = get().selectedId) {
    if (!id) return;
    const target = findSignal(get().project, id);
    if (target?.kind === 'derived') {
      const ast = storedAst(target.expr);
      if (!ast) return;
      actions.updateSignal(id, (s) => {
        if (s.kind !== 'derived') return;
        if (isLogic(ast)) [s.logicHigh, s.logicLow] = [s.logicLow, s.logicHigh];
        else s.expr = print({ k: 'neg', a: ast }, storedRef);
      });
      return;
    }
    if (target?.kind === 'timing') {
      actions.updateTiming(id, (s) => {
        [s.low, s.high] = [neg(s.low), neg(s.high)];
        for (const g of s.segments) if (g.value !== undefined) g.value = neg(g.value);
      });
      return;
    }
    actions.updateGenerator(id, (s) => {
      switch (s.generator) {
        case 'sine':
        case 'cosine':
        case 'triangle':
        case 'sawtooth':
          s.params.amplitude = neg(s.params.amplitude);
          s.params.offset = neg(s.params.offset);
          break;
        case 'square':
        case 'pulse':
          s.params.high = neg(s.params.high);
          s.params.low = neg(s.params.low);
          break;
        case 'dc':
          s.params.level = neg(s.params.level);
          break;
        case 'exponential':
          s.params.initial = neg(s.params.initial);
          s.params.final = neg(s.params.final);
          break;
        case 'damped':
          s.params.amplitude = neg(s.params.amplitude);
          s.params.offset = neg(s.params.offset);
          break;
        case 'piecewise':
          s.params.points = s.params.points.map(([t, y]) => [t, neg(y)]);
          break;
        case 'bits':
        case 'prbs':
          s.params.high = neg(s.params.high);
          s.params.low = neg(s.params.low);
          break;
        case 'chirp':
          s.params.amplitude = neg(s.params.amplitude);
          s.params.offset = neg(s.params.offset);
          break;
        case 'noise':
          s.params.mean = neg(s.params.mean);
          s.params.rms = neg(s.params.rms); // negative σ = every sample inverted
          break;
      }
    });
  },

  /** Move signal `id` to position `toIndex` in the display order. */
  reorder(id: string, toIndex: number) {
    // Position in the flattened display order; the signal joins the group found there.
    const fig = activeFigure(get().project);
    const flat = fig.panels.flatMap((g) => g.traces.map((t) => ({ g: g.id, id: t.signalId }))).filter((x) => x.id !== id);
    const at = flat[Math.max(0, Math.min(flat.length, toIndex))];
    if (at) {
      const g = fig.panels.find((x) => x.id === at.g)!;
      actions.moveSignal(id, at.g, g.traces.filter((t) => t.signalId !== id).findIndex((t) => t.signalId === at.id));
    } else {
      const last = fig.panels[fig.panels.length - 1]!;
      actions.moveSignal(id, last.id, last.traces.filter((t) => t.signalId !== id).length);
    }
  },

  /** Move a signal into group `groupId` at `index` (within the active figure). */
  moveSignal(id: string, groupId: string, index: number) {
    commit((d) => {
      const fig = activeFigure(d);
      const target = fig.panels.find((g) => g.id === groupId);
      if (!target) return;
      for (const g of fig.panels) g.traces = g.traces.filter((t) => t.signalId !== id);
      target.traces.splice(Math.max(0, Math.min(target.traces.length, index)), 0, { signalId: id });
    });
  },

  // --- groups (active figure) ---

  /** New group at the end; the selected signal (if any) moves into it. */
  addGroup(): string {
    const id = newId('g');
    const sel = get().selectedId;
    commit((d) => {
      const fig = activeFigure(d);
      if (fig.panels.length === 1 && !fig.panels[0]!.name) fig.panels[0]!.name = 'Signals';
      const g: Panel = { id, name: groupName(fig), traces: [], yAxis: { auto: true, min: -1, max: 1, title: '' } };
      if (sel && fig.panels.some((x) => x.traces.some((t) => t.signalId === sel))) {
        for (const x of fig.panels) x.traces = x.traces.filter((t) => t.signalId !== sel);
        g.traces.push({ signalId: sel });
      }
      fig.panels.push(g);
    });
    return id;
  },

  updateGroup(id: string, patch: Partial<Pick<Panel, 'name' | 'share' | 'collapsed'>>) {
    commit((d) => {
      const g = activeFigure(d).panels.find((x) => x.id === id);
      if (g) Object.assign(g, patch);
    });
  },

  /** Show/hide or lock/unlock every signal of a group. */
  setGroupSignals(id: string, patch: { visible?: boolean; locked?: boolean }) {
    const g = activeFigure(get().project).panels.find((x) => x.id === id);
    if (!g) return;
    const ids = new Set(g.traces.map((t) => t.signalId));
    commit((d) => {
      for (const s of d.signals) {
        if (!ids.has(s.id)) continue;
        if (patch.visible !== undefined) s.style.visible = patch.visible;
        if (patch.locked !== undefined) s.locked = patch.locked;
      }
    });
  },

  moveGroup(id: string, dir: -1 | 1) {
    commit((d) => {
      const panels = activeFigure(d).panels;
      const i = panels.findIndex((g) => g.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= panels.length) return;
      [panels[i], panels[j]] = [panels[j]!, panels[i]!];
    });
  },

  /** Delete a group; its signals move to the neighbouring group (the last group cannot be deleted). */
  deleteGroup(id: string) {
    commit((d) => {
      const panels = activeFigure(d).panels;
      if (panels.length <= 1) return;
      const i = panels.findIndex((g) => g.id === id);
      if (i < 0) return;
      const into = panels[i > 0 ? i - 1 : 1]!;
      into.traces.push(...panels[i]!.traces);
      panels.splice(i, 1);
    });
  },

  // --- figures ---

  switchFigure(id: string) {
    const st = get();
    if (id === st.activeFigureId || !st.project.figures.some((f) => f.id === id)) return;
    const views = { ...st.views, [st.activeFigureId]: st.view };
    set({ activeFigureId: id, views, view: views[id] ?? defaultView(st.project, id), notice: null });
  },

  /**
   * New figure. `from` = id of a figure to start from: its groups and signals are shown in the
   * new figure. 'share' = the very same signals (an edit shows in both figures); 'copy' = independent
   * copies of the signals (and of whatever they depend on). Without `from` the figure starts empty.
   */
  addFigure(from?: { figureId: string; signals: 'share' | 'copy' }): string {
    const id = newId('f');
    const cur = activeFigure(get().project);
    const src = from ? get().project.figures.find((f) => f.id === from.figureId) : undefined;
    commit((d) => {
      const fig = blankFigure(d, cur, id);
      let { panels } = fig;
      let lanes = src?.lanes;
      if (src) {
        panels = structuredClone(src.panels).map((g) => ({ ...g, id: newId('g') }));
        if (from!.signals === 'copy') {
          const ids = copySignalsInto(d, panels);
          if (lanes) lanes = Object.fromEntries(Object.entries(lanes).map(([id, l]) => [ids.get(id) ?? id, l]));
        }
      }
      d.figures.push({ ...fig, mode: src ? src.mode : cur.mode, panels, ...(lanes ? { lanes: structuredClone(lanes) } : {}) });
    });
    actions.switchFigure(id);
    return id;
  },

  duplicateFigure(id = get().activeFigureId): string {
    const src = activeFigure(get().project, id);
    const nid = newId('f');
    commit((d) => {
      const copy = structuredClone(src) as Figure;
      copy.id = nid;
      copy.name = `${src.name} copy`;
      // New group ids; per-panel axis settings keyed by group panels follow them.
      const ren = new Map<string, string>();
      for (const g of copy.panels) {
        const ng = newId('g');
        ren.set(g.id, ng);
        g.id = ng;
      }
      if (copy.axes?.y) {
        copy.axes.y = Object.fromEntries(
          Object.entries(copy.axes.y).map(([k, v]) => [k.startsWith('group-') ? `group-${ren.get(k.slice(6)) ?? k.slice(6)}` : k, v]),
        );
      }
      d.figures.splice(d.figures.findIndex((f) => f.id === id) + 1, 0, copy);
    });
    const st = get();
    const v = id === st.activeFigureId ? st.view : st.views[id];
    if (v) set({ views: { ...st.views, [nid]: structuredClone(v) } });
    actions.switchFigure(nid);
    return nid;
  },

  renameFigure(id: string, name: string) {
    commit((d) => {
      const f = d.figures.find((x) => x.id === id);
      if (f) f.name = name.trim() || f.name;
    });
  },

  deleteFigure(id: string) {
    const st = get();
    if (st.project.figures.length <= 1) return notify('A project needs at least one figure.');
    const idx = st.project.figures.findIndex((f) => f.id === id);
    if (id === st.activeFigureId) {
      const next = st.project.figures[idx > 0 ? idx - 1 : 1]!;
      actions.switchFigure(next.id);
    }
    commit((d) => {
      d.figures = d.figures.filter((f) => f.id !== id);
    });
  },

  /** Create a PWM signal set (carrier, references, gates, voltages) as new groups, in one undo step. */
  createPwm(config: PwmConfig): string | null {
    if (!(config.f1 >= 0)) return 'The reference frequency must not be negative.';
    if (config.f1 === 0 && config.topology === 'three-phase') return 'A DC reference (f₁ = 0) is only available for single-phase topologies.';
    // A DC reference has no period of its own: show a few carrier periods.
    let span = config.f1 > 0 ? Math.min(2 / config.f1, 1) : Math.min(10 / config.fc, 1);
    // Dead time and load currents make every switching edge expensive. With a very high carrier the
    // usual two-period window holds thousands of cycles (100 kHz / 170 Hz: tens of seconds of
    // computation): start with the first 100 carrier cycles, the rest is a zoom-out away.
    const dense = (config.load || config.deadTime > 0) && span * config.fc > 100;
    if (dense) span = 100 / config.fc;
    actions.addSignalSet(buildPwm(config, newId, get().project.signals.length), span);
    if (dense) notify('Dense PWM with dead time or load: showing the first 100 carrier cycles. Zoom out to see more (it takes longer to draw).');
    return null;
  },

  /** Create a rectifier / phase-control signal set as new groups, in one undo step. */
  createRectifier(config: RectifierConfig): void {
    actions.addSignalSet(buildRectifier(config, newId, get().project.signals.length), Math.min(2 / config.f, 1));
  },

  /** Create an AM / DSB-SC / FM / PM signal set as new groups, in one undo step. */
  createModulation(config: ModulationConfig): void {
    actions.addSignalSet(buildModulation(config, newId, get().project.signals.length), Math.min(2 / config.fm, 1));
  },

  /** Create editable signals from imported measurement data; returns an error message or null. */
  createCsvImport(table: CsvTable, config: CsvImportConfig): string | null {
    const built = buildCsvImport(table, config, newId, get().project.signals.length);
    if (typeof built === 'string') return built;
    actions.addSignalSet(built, Math.max(built.duration, 1e-12) * 1.02);
    return null;
  },

  /**
   * Import a WaveJSON (WaveDrom) text whose cycle lasts `period` seconds into a figure, or a new one (null),
   * in one undo step. Returns a message if the text cannot be read; then nothing changes.
   */
  importWaveJson(text: string, period: number, figureId: string | null): string | null {
    const doc = parseWaveJson(text);
    if (typeof doc === 'string') return doc;
    const built = buildWaveImport(doc, period, newId, get().project.signals.length);
    if (typeof built === 'string') return built;
    const notes = [...doc.notes, ...built.notes];
    const target = figureId === null ? undefined : get().project.figures.find((f) => f.id === figureId);
    if (figureId !== null && !target) return 'That figure no longer exists.';
    if (target?.cycles && (built.cycles.head || built.cycles.foot || target.cycles.period !== period)) notes.push('The figure keeps the cycle grid it had.');
    if (target && target.id !== get().activeFigureId) actions.switchFigure(target.id);
    actions.addSignalSet(built, built.duration, built.annotations, { lanes: built.lanes, cycles: built.cycles, newFigure: !target });
    if (notes.length) notify(notes.join(' '));
    return null;
  },

  /** Cycle grid of the active figure; null removes it. */
  setCycles(cycles: FigureCycles | null, key?: string) {
    commit((d) => {
      const fig = activeFigure(d);
      if (cycles) fig.cycles = cycles;
      else delete fig.cycles;
    }, key);
  },

  /** Create UART / SPI / I²C frames with decoded-field annotations; returns an error message or null. */
  createProtocol(config: ProtocolConfig): string | null {
    const built = buildProtocol(config, newId, get().project.signals.length);
    if (typeof built === 'string') return built;
    actions.addSignalSet(built, built.duration * 1.02, built.annotations);
    for (const [sid, r] of Object.entries(built.yRanges)) actions.setYRange(`stack-${sid}`, r);
    return null;
  },

  /** Add a built set of signals and groups to the active figure (stacked) or a new one, in one undo step. */
  addSignalSet(built: SignalSet, span: number, annotations: Array<Omit<Annotation, 'id'>> = [], extra: { lanes?: Record<string, LaneStyle>; cycles?: FigureCycles; newFigure?: boolean } = {}): void {
    const p = get().project;
    // Unique names: a set may be created several times.
    const names = new Set(p.signals.map((s) => s.name));
    for (const sig of built.signals) {
      let n = sig.name;
      for (let i = 2; names.has(n); i++) n = `${sig.name} ${i}`;
      sig.name = n;
      names.add(n);
    }
    const figureId = extra.newFigure ? newId('f') : get().activeFigureId;
    const cur = activeFigure(p);
    commit((d) => {
      d.signals.push(...built.signals);
      if (extra.newFigure) d.figures.push(blankFigure(d, cur, figureId));
      const fig = activeFigure(d, figureId);
      if (extra.lanes && Object.keys(extra.lanes).length) fig.lanes = { ...fig.lanes, ...extra.lanes };
      if (extra.cycles) fig.cycles ??= extra.cycles;
      // Replace an empty default group, otherwise append.
      if (fig.panels.length === 1 && fig.panels[0]!.traces.length === 0) fig.panels = built.groups;
      else fig.panels.push(...built.groups);
      fig.mode = 'stacked';
      if (annotations.length) (fig.annotations ??= []).push(...annotations.map((a) => ({ ...a, id: newId('a') })));
    });
    if (extra.newFigure) actions.switchFigure(figureId);
    set({ selectedId: built.signals[built.signals.length - 1]!.id });
    actions.setXRange([0, span]);
  },

  /** Three sines 120° apart (same frequency/amplitude as the selection if it is a sine) in a shared group. */
  addThreePhaseSet(): void {
    const p = get().project;
    const sel = findSignal(p, get().selectedId);
    const base = sel && sel.kind === 'generator' && (sel.generator === 'sine' || sel.generator === 'cosine') ? sel : null;
    const f = base?.timing.frequency ?? 50;
    const amp = base && 'amplitude' in base.params ? base.params.amplitude : 1;
    const unit = base?.unit ?? 'V';
    const gid = newId('g');
    const sigs: GeneratorSignalDef[] = [0, -120, 120].map((ph, i) => {
      const d: GeneratorSignalDef = {
        id: newId(),
        name: uniqueName(p, `${['V_a', 'V_b', 'V_c'][i]}`),
        unit,
        locked: false,
        style: { color: ['#0072B2', '#D55E00', '#009E73'][i]!, lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
        kind: 'generator',
        ...defaultGenerator('sine'),
      };
      d.timing.frequency = f;
      d.timing.phaseDeg = ph;
      if (d.generator === 'sine') d.params.amplitude = amp;
      return d;
    });
    commit((d) => {
      d.signals.push(...sigs);
      const fig = activeFigure(d);
      const g: Panel = { id: gid, name: groupName(fig).replace('Group', 'Three-phase'), share: true, traces: sigs.map((x) => ({ signalId: x.id })), yAxis: { auto: true, min: -1, max: 1, title: '' } };
      if (fig.panels.length === 1 && fig.panels[0]!.traces.length === 0) fig.panels = [g];
      else fig.panels.push(g);
    });
    set({ selectedId: sigs[0]!.id });
    if (p.signals.length === 0) actions.fitAll();
  },

  /** Complementary pair with dead time from the selected (logic) signal. */
  addComplementaryPair(td?: number): void {
    const p = get().project;
    const sel = findSignal(p, get().selectedId);
    if (!sel) return notify('Select the gate (logic) signal to complement first.');
    const period = compiled(sel, p).period;
    const dt = td ?? (period ? period / 100 : 1e-6);
    const lit = siLiteral(dt);
    const g = `#{${sel.id}}`;
    const mk = (suffix: string, expr: string): DerivedSignalDef => ({
      id: newId('d'),
      name: uniqueName(p, `${sel.name}${suffix}`),
      unit: sel.unit,
      locked: false,
      style: { color: nextColor(p), lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
      kind: 'derived',
      expr,
      logicHigh: 1,
      logicLow: 0,
      threshold: 0.5,
      resolution: null,
    });
    const hi = mk(' high', `and(${g}, delay(${g}, ${lit}))`);
    const lo = mk(' low', `and(!${g}, delay(!${g}, ${lit}))`);
    lo.style.color = paletteColor((p.signals.length + 1) % 8);
    commit((d) => {
      d.signals.push(hi, lo);
      const grp = targetGroup(activeFigure(d));
      grp.traces.push({ signalId: hi.id }, { signalId: lo.id });
    });
    set({ selectedId: hi.id });
    notify(`Complementary pair with ${formatSI(dt, 's')} dead time: edit the delay in the expressions.`);
  },

  /** Show an existing project signal in the active figure. */
  addToFigure(signalId: string) {
    commit((d) => {
      const fig = activeFigure(d);
      if (fig.panels.some((g) => g.traces.some((t) => t.signalId === signalId))) return;
      fig.panels[fig.panels.length - 1]!.traces.push({ signalId });
    });
    set({ selectedId: signalId });
  },

  /** Remove a signal from the active figure only (it stays in the project). */
  removeFromFigure(signalId: string) {
    commit((d) => {
      for (const g of activeFigure(d).panels) g.traces = g.traces.filter((t) => t.signalId !== signalId);
      dropLane(activeFigure(d), signalId);
      dropGaps(activeFigure(d), signalId);
    });
    if (get().selectedId === signalId) set({ selectedId: null });
  },

  /** Set a signal's position on the timeline. Use one `key` per drag gesture. */
  setDelay(id: string, delay: number, key?: string) {
    actions.updateSignal(id, (s) => void (s.kind !== 'derived' && (s.timing.delay = delay)), key);
  },

  /** Edit a generator signal (no-op for the other kinds). */
  updateGenerator(id: string, recipe: (s: Draft<GeneratorSignalDef>) => void, key?: string) {
    actions.updateSignal(
      id,
      (s) => {
        if (s.kind === 'generator') recipe(s);
      },
      key,
    );
  },

  /**
   * Create a derived signal from a template applied to the selected signal (A) and,
   * for binary operations, the next visible signal (B). Returns the new id or null.
   */
  addDerived(
    template: (a: string, b: string, ctx: { periodA?: number }) => string,
    arity: 1 | 2,
    name: string,
    unitOf?: (inputUnit: string) => string,
  ): string | null {
    const p = get().project;
    const ordered = orderedSignals(p);
    const a = findSignal(p, get().selectedId) ?? ordered[0];
    if (!a) {
      notify('Add a waveform first: operations work on existing signals.');
      return null;
    }
    let b: SignalDef | undefined;
    if (arity === 2) {
      const idx = ordered.findIndex((s) => s.id === a.id);
      const rest = [...ordered.slice(idx + 1), ...ordered.slice(0, idx)].filter((s) => s.id !== a.id);
      b = rest.find((s) => s.style.visible) ?? rest[0];
      if (!b) {
        notify('This operation needs two signals. Add another waveform first.');
        return null;
      }
    }
    // Characteristic time of A: the bit time of a bit stream (also behind expressions), else its period.
    const expr = template(`#{${a.id}}`, b ? `#{${b.id}}` : '', { periodA: bitTimeOf(p, a) ?? compiled(a, p).period });
    const ast = storedAst(expr);
    const def: DerivedSignalDef = {
      id: newId('d'),
      name: uniqueName(p, name),
      unit: unitOf ? unitOf(a.unit) : ast && isLogic(ast) ? 'V' : a.unit,
      locked: false,
      style: { color: nextColor(p), lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
      kind: 'derived',
      expr,
      logicHigh: 1,
      logicLow: 0,
      threshold: 0.5,
      resolution: null,
    };
    commit((d) => {
      d.signals.push(def);
      targetGroup(activeFigure(d)).traces.push({ signalId: def.id });
    });
    set({ selectedId: def.id });
    return def.id;
  },

  /** Rename a signal; refused (with a notice) if the name is empty, taken or contains “]”. */
  renameSignal(id: string, name: string): boolean {
    const p = get().project;
    const err = signalNameError(p, id, name);
    if (err) {
      editor.setState({ notice: err });
      return false;
    }
    actions.updateSignal(id, (d) => void (d.name = name.trim()));
    return true;
  },

  /**
   * Set a derived signal's expression from display text ("Name = expr" allowed).
   * Returns an error (message + position) or null on success.
   */
  setExpression(id: string, text: string): { message: string; pos: number } | null {
    const p = get().project;
    const sig = findSignal(p, id);
    if (!sig || sig.kind !== 'derived') return { message: 'Not an expression signal.', pos: 0 };
    if (sig.locked) return { message: 'Signal is locked.', pos: 0 };
    const { name, expr } = splitAssignment(text);
    const offset = text.length - expr.length;
    let ast;
    try {
      ast = parseExpr(expr, (n) => resolveName(p, n, id));
    } catch (e) {
      if (e instanceof ExprError) return { message: e.message, pos: e.pos + offset };
      throw e;
    }
    const refs = refsOf(ast);
    if (refs.has(id)) return { message: 'A signal cannot use itself.', pos: offset };
    if (createsCycle(p, id, refs)) return { message: 'This would create a circular dependency.', pos: offset };
    const stored = print(ast, storedRef);
    const newName = name?.trim();
    if (newName) {
      const err = signalNameError(p, id, newName);
      if (err) return { message: err, pos: 0 };
    }
    actions.updateSignal(id, (s) => {
      if (s.kind !== 'derived') return;
      s.expr = stored;
      if (newName) s.name = newName;
    });
    return null;
  },

  /**
   * Shift signal `id` (via its delay) so that one of its features coincides with the
   * nearest feature of the same kind on `refId`. Returns a status message.
   */
  alignFeature(id: string, refId: string, kind: AlignKind): string {
    const p = get().project;
    const sig = findSignal(p, id);
    const ref = findSignal(p, refId);
    if (!sig || !ref) return 'Select a signal and a reference.';
    if (sig.kind === 'derived') return 'Derived signals follow their inputs; use delay() to shift them.';
    const s = compiled(sig, p);
    const r = compiled(ref, p);
    const [v0, v1] = get().view.xRange;
    const span = Math.max(v1 - v0, s.period ?? 0, r.period ?? 0);
    const mine = alignPoints(s, kind, v0 - span, v1 + span);
    if (mine.length === 0) return `“${sig.name}” has no ${ALIGN_LABELS[kind]} near the view.`;
    // Use the signal's matching feature closest to the middle of the view.
    const mid = (v0 + v1) / 2;
    const a = mine.reduce((x, y) => (Math.abs(y - mid) < Math.abs(x - mid) ? y : x));
    const reach = Math.max(span, (r.period ?? 0) * 1.01);
    const theirs = alignPoints(r, kind, a - reach, a + reach);
    if (theirs.length === 0) return `“${ref.name}” has no ${ALIGN_LABELS[kind]} near the view.`;
    const b = theirs.reduce((x, y) => (Math.abs(y - a) < Math.abs(x - a) ? y : x));
    if (b === a) return 'Already aligned.';
    actions.setDelay(id, sig.timing.delay + (b - a));
    return `Aligned ${ALIGN_LABELS[kind]} of “${sig.name}” to “${ref.name}”.`;
  },

  /** Set the phase parameter of `id` so it leads `refId` by `deg` (fundamental phase). */
  setPhaseDifference(id: string, refId: string, deg: number): string {
    const p = get().project;
    const sig = findSignal(p, id);
    const ref = findSignal(p, refId);
    if (!sig || !ref) return 'Select a signal and a reference.';
    if (sig.kind !== 'generator' || ref.kind !== 'generator') return 'Phase difference is defined between generator signals.';
    const phase = phaseForDifference(sig, ref, deg);
    if (phase === null) return 'Phase difference needs two periodic signals with the same frequency.';
    actions.updateGenerator(id, (s) => void (s.timing.phaseDeg = Number(phase.toPrecision(12))));
    return `“${sig.name}” now leads “${ref.name}” by ${deg}°.`;
  },

  // --- view (not undoable) ---

  setXRange(r: Range) {
    const st = get();
    set({ view: { ...st.view, xRange: r } });
    // Grid view with linked time axes: apply the same range to the linked figures.
    const link = st.project.grid?.link ?? 'none';
    if (!st.gridView || link === 'none') return;
    const figs = st.project.figures;
    const cols = gridColumns(figs.length, st.project.grid);
    const ai = figs.findIndex((f) => f.id === st.activeFigureId);
    const views = { ...st.views };
    figs.forEach((f, i) => {
      if (f.id === st.activeFigureId) return;
      if (link === 'columns' && i % cols !== ai % cols) return;
      views[f.id] = { ...(views[f.id] ?? defaultView(st.project, f.id)), xRange: r };
    });
    set({ views });
  },

  setGridView(on: boolean) {
    set({ gridView: on });
  },

  setGrid(patch: Partial<GridSettings>) {
    commit((d) => {
      d.grid = { columns: null, link: 'none', ...(d.grid ?? {}), ...patch };
    });
  },

  setYRange(panelId: string, r: Range | null) {
    set((s) => ({ view: { ...s.view, yRanges: { ...s.view.yRanges, [panelId]: r } } }));
  },

  resetYRanges() {
    set((s) => ({ view: { ...s.view, yRanges: {} } }));
  },

  fitAll() {
    const p = get().project;
    const visible = orderedSignals(p).filter((s) => s.style.visible);
    set((st) => ({ view: { ...st.view, xRange: fitTimeRange(visible.map((s) => compiled(s, p))), yRanges: {} } }));
  },

  fitSelected() {
    const sig = findSignal(get().project, get().selectedId);
    if (!sig) return actions.fitAll();
    set((s) => ({ view: { ...s.view, xRange: fitTimeRange([compiled(sig, s.project)]) } }));
  },

  // --- measurement cursors (view state: saved in files, not undoable) ---

  /** Signal measured by the cursors: the pinned target, else the selection, else the first visible. */
  measureTarget(): SignalDef | undefined {
    const st = get();
    const visible = orderedSignals(st.project).filter((s) => s.style.visible);
    return (
      findSignal(st.project, st.view.cursors.target) ??
      visible.find((s) => s.id === st.selectedId) ??
      visible[0]
    );
  },

  setCursors(patch: Partial<Cursors>) {
    set((st) => ({ view: { ...st.view, cursors: { ...st.view.cursors, ...patch } } }));
  },

  setCursor(kind: 't' | 'y', index: 0 | 1, value: number | null) {
    const c = get().view.cursors;
    const arr: [number | null, number | null] = [...c[kind]];
    arr[index] = value;
    actions.setCursors({ [kind]: arr });
  },

  /** Show both time cursors at 1/3 and 2/3 of the view, or hide them. */
  toggleTimeCursors() {
    const { cursors, xRange } = get().view;
    if (cursors.t.some((x) => x !== null)) return actions.setCursors({ t: [null, null] });
    const [a, b] = xRange;
    actions.setCursors({ t: [a + (b - a) / 3, a + (2 * (b - a)) / 3] });
  },

  /** Show both level cursors inside the target's range, or hide them. */
  toggleLevelCursors() {
    const st = get();
    if (st.view.cursors.y.some((x) => x !== null)) return actions.setCursors({ y: [null, null] });
    const target = actions.measureTarget();
    if (!target) return notify('Add a signal first.');
    const r = rangeOf(compiled(target, st.project), st.view.xRange[0], st.view.xRange[1]) ?? [-1, 1];
    const [lo, hi] = r[1] > r[0] ? r : [r[0] - 1, r[0] + 1];
    actions.setCursors({ y: [lo + (hi - lo) * 0.25, lo + (hi - lo) * 0.75] });
  },

  clearNotice() {
    set({ notice: null });
  },
};

/** Resolve a display name in an expression to a signal id (exact name match). */
export function resolveName(p: Project, name: string, _self?: string): string | null {
  return p.signals.find((s) => s.name === name)?.id ?? null;
}

/** Display text of a stored expression, using current signal names. */
export function exprToDisplay(p: Project, stored: string): string {
  const ast = storedAst(stored);
  return ast ? astToDisplay(p, ast) : stored;
}

/** Display text of an expression tree, using current signal names. */
export function astToDisplay(p: Project, ast: Node): string {
  return print(ast, (id) => {
    const s = p.signals.find((x) => x.id === id);
    return s ? nameToken(s.name) : '[missing signal]';
  });
}

/** View of any figure: the live view for the active one, the saved (or default) view otherwise. */
export function viewOf(st: EditorState, figId: string): ViewState {
  return figId === st.activeFigureId ? st.view : (st.views[figId] ?? defaultView(st.project, figId));
}

// A signal that cannot be computed within the budget is left out (drawn as undefined): say why.
onBudgetExceeded(() => {
  // Deferred: this can fire while a component is rendering.
  queueMicrotask(() => editor.setState({ notice: 'A signal is too heavy to compute (over 3 s) and was left out. Try a shorter time window, fewer chained operations or a lower carrier frequency.' }));
});
