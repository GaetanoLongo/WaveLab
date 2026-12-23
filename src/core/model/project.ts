/**
 * Project document model — exactly what is serialized into a .wlab file.
 *
 * Hierarchy:  Project → Figures → Panels → Traces (references to signals)
 *  - Overlay mode  = one panel holding several traces.
 *  - Stacked mode  = several panels, one trace each, all sharing the figure's time axis.
 */

import type { CycleGrid, GeneratorDef, TimingParams } from './signal-defs';
import type { AxisStyle, FigureTitle, StyleOverrides } from '../plot/layout';

export const SCHEMA_VERSION = 1;
export const FILE_EXTENSION = '.wlab';

export type LineDash = 'solid' | 'dashed' | 'dotted' | 'dashdot';

export interface SignalStyle {
  color: string;
  lineWidth: number;
  dash: LineDash;
  visible: boolean;
  showInLegend: boolean;
}

export interface SignalMeta {
  id: string;
  name: string;
  /** Physical quantity unit for the vertical axis, e.g. "V" or "A". */
  unit: string;
  locked: boolean;
  style: SignalStyle;
}

/** Signal defined by a waveform generator. */
export type GeneratorSignalDef = SignalMeta & { kind: 'generator' } & GeneratorDef;

/**
 * Signal defined by an expression of other signals (operations, comparators, logic…).
 * `expr` is the stored form: signals are referenced by id as #{id}, so renames are safe.
 */
export interface DerivedParams {
  expr: string;
  /** Output levels when the expression is logic (comparison, and/or/not…). */
  logicHigh: number;
  logicLow: number;
  /** Analog inputs of logic operators count as 1 above this value. */
  threshold: number;
  /** Computational sampling step in seconds; null = automatic (1/64 of the shortest input period). */
  resolution: number | null;
}
export type DerivedSignalDef = SignalMeta & { kind: 'derived' } & DerivedParams;

/** Signal written as a timing diagram: a sequence of states, not a formula. */
export type TimingSignalDef = SignalMeta & { kind: 'timing'; timing: { delay: number } } & TimingParams;

export type SignalDef = GeneratorSignalDef | DerivedSignalDef | TimingSignalDef;

export interface AxisConfig {
  auto: boolean;
  min: number;
  max: number;
  title: string;
}

export interface Trace {
  signalId: string;
}

/**
 * A group of signals in a figure (shown as a named block in the signal list).
 * In stacked mode a group with `share` is drawn as one panel with all its signals.
 */
export interface Panel {
  id: string;
  traces: Trace[];
  yAxis: AxisConfig;
  /** Group name; undefined for the default unnamed group. */
  name?: string;
  /** Stacked mode: overlay this group's signals in one shared panel. */
  share?: boolean;
  /** Collapsed in the signal list (UI only, saved for convenience). */
  collapsed?: boolean;
}

/**
 * Annotation in data coordinates (it stays attached to the data when zooming).
 *  - text:  `text` at (t0, y0)
 *  - arrow: from (t0, y0) to (t1, y1), optional `text` at the tail
 *  - dim-t: horizontal dimension between t0 and t1 at height y0 (label: Δt unless `text`)
 *  - dim-y: vertical dimension between y0 and y1 at time t0 (label: ΔV / Δy unless `text`)
 *  - gap:   two slanted strokes across the timing lane of `on` at t0 (time left out; visual only)
 * `on` = signal whose panel (and vertical units) the annotation uses; null = first panel.
 */
/** Shapes of a connector between two edges, as WaveDrom writes them: straight, curved, and with right angles. */
export const CONNECTORS = ['-', '~', '-~', '~-', '-|', '|-', '-|-'] as const;
export type Connector = (typeof CONNECTORS)[number];

/** An edge of a signal, counted from the start of the signal (first = 0). */
export interface EdgeRef {
  signal: string;
  dir: 'rise' | 'fall' | 'any';
  /** null = no edge: the stored time, at the height of this signal. */
  index: number | null;
  /** Point of a sloped transition or of its window (default: mid). */
  at?: 'mid' | 'start' | 'end';
}

export interface Annotation {
  id: string;
  kind: 'text' | 'arrow' | 'dim-t' | 'dim-y' | 'gap';
  on: string | null;
  t0: number;
  y0: number;
  t1: number;
  y1: number;
  text: string;
  color: string;
  /** Line thickness of arrows and dimension markers, as a multiple of the default (1 when absent). */
  width?: number;
  /** Text size as a multiple of the figure's font size (1 when absent). */
  size?: number;
  /** Edges the ends (t0, y0) and (t1, y1) are attached to. The stored times follow them and stay when an edge goes. */
  a0?: EdgeRef;
  a1?: EdgeRef;
  /** Arrows: connector shape, with the label in the middle. Absent = plain arrow with the label at its tail. */
  shape?: Connector;
  /** Heads of a connector (end when absent). */
  heads?: 'none' | 'start' | 'end' | 'both';
}

/** How a signal is drawn in one figure's stacked mode (a timing-diagram lane, or its ordinary trace). */
export interface LaneStyle {
  display: 'analog' | 'logic' | 'bus';
  /** Bus lanes: text of each constant run (default: decimal). */
  busFormat?: 'hex' | 'dec' | 'bin' | 'si';
  /** Logic lanes: values ≥ threshold are 1. Absent: midpoint of the signal's range. */
  threshold?: number;
  /** Clock-style arrowheads on all rising or falling edges (timing signals can also mark single edges). */
  arrows?: 'rise' | 'fall';
  /** Empty rows above the lane. */
  space?: number;
}

/** Numbers and text above or below the plots, counting the cycles of a grid. */
export interface CycleLabels {
  text?: string;
  /** Number of the first cycle start; the numbers stand on the cycle lines. */
  tick?: number;
  /** Number of the first cycle; the numbers stand in the middle of the cycles. */
  tock?: number;
  /** Write only every n-th number. */
  every?: number;
}

/** Clock cycles drawn over the time axis: dotted lines, and numbers from `origin` on. */
export interface FigureCycles extends CycleGrid {
  head?: CycleLabels;
  foot?: CycleLabels;
}

export interface Figure {
  id: string;
  name: string;
  mode: 'overlay' | 'stacked';
  panels: Panel[];
  /** Shared horizontal (time) axis, seconds. */
  xAxis: AxisConfig;
  /** Style preset id ('light' | 'minimal'; more in M9). Used on screen and for export. */
  stylePreset: string;
  showLegend: boolean;
  /** Overrides on top of the preset (colours, fonts, legend position, margins, line scale). */
  style?: StyleOverrides;
  /** Axis presentation: time axis and vertical axes by panel id ("overlay" or "stack-<signal id>"). */
  axes?: { x?: AxisStyle; y?: Record<string, AxisStyle> };
  /** Labels, arrows and dimension markers drawn on the plot and in exports. */
  annotations?: Annotation[];
  /** Title above all panels (font, size and alignment are free). */
  title?: FigureTitle;
  /** Timing lanes by signal id, used in stacked mode. Absent entry: ordinary trace, or a lane for timing signals. */
  lanes?: Record<string, LaneStyle>;
  /** Cycle grid (global time). In lanes its lines replace those of the time axis. */
  cycles?: FigureCycles;
}

/** Measurement cursors: two time cursors (all panels) and two level cursors (target's panel). */
export interface Cursors {
  t: [number | null, number | null];
  y: [number | null, number | null];
  /** Signal that is measured and whose panel/units the level cursors use (null = selected signal). */
  target: string | null;
}

export const NO_CURSORS: Cursors = { t: [null, null], y: [null, null], target: null };

/** Saved view (zoom/pan, cursors) so a reopened project looks the same. */
export interface SavedView {
  xRange: [number, number];
  /** Manual vertical ranges by panel id (absent = automatic). */
  yRanges: Record<string, [number, number]>;
  cursors?: Cursors;
  /** Views of the other figures, by figure id (zoom and cursors are per figure). */
  byFigure?: Record<string, { xRange: [number, number]; yRanges: Record<string, [number, number]>; cursors?: Cursors }>;
  /** Figure shown when the project was saved. */
  activeFigure?: string;
  /** Figures shown as a grid when the project was saved. */
  gridView?: boolean;
}

/** Grid view of all figures: columns (null = automatic) and time-axis linking. */
export interface GridSettings {
  columns: number | null;
  link: 'none' | 'columns' | 'all';
}

export interface Project {
  schemaVersion: number;
  appVersion: string;
  name: string;
  signals: SignalDef[];
  figures: Figure[];
  grid?: GridSettings;
}

/** Number of grid columns for n figures. */
export function gridColumns(n: number, g?: GridSettings): number {
  return Math.max(1, Math.min(n, g?.columns ?? Math.ceil(Math.sqrt(n))));
}

export function emptyProject(name = 'Untitled'): Project {
  return {
    schemaVersion: SCHEMA_VERSION,
    appVersion: __APP_VERSION__,
    name,
    signals: [],
    figures: [
      {
        id: 'fig-1',
        name: 'Figure 1',
        mode: 'overlay',
        panels: [{ id: 'panel-1', traces: [], yAxis: autoAxis('') }],
        xAxis: { auto: true, min: 0, max: 0.04, title: 'Time' },
        stylePreset: 'light',
        showLegend: true,
      },
    ],
  };
}

export function autoAxis(title: string): AxisConfig {
  return { auto: true, min: -1, max: 1, title };
}
