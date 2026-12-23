/**
 * Interactive plot. Rendering goes through the same Scene → SVG path used by the
 * exporters; this component only adds mouse interaction:
 *   drag on a trace   move that signal in time (snapping; hold Alt to move freely)
 *   drag a transition of a timing signal: move that transition (same snapping)
 *   drag elsewhere    pan time axis
 *   click a trace     select it
 *   wheel             zoom time axis around the pointer
 *   Shift + wheel     zoom vertical axis of the panel under the pointer
 *   Shift + drag      box zoom (time + vertical range of that panel)
 *   double-click      fit all; on a bus cell of a timing signal: edit its text
 *   pinch (touch)     zoom time axis around the fingers; two-finger drag pans
 * Guides and the zoom box are drawn in an overlay that is never exported.
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildFigure,
  panelAt,
  panelsForGroups,
  type GroupInput,
  pxToT,
  pxToY,
  timeTicks,
  tToPx,
  yToPx,
  type AxisStyle,
  type CursorSpec,
  type FigureLayout,
  type FigureTitle,
  type PlotTheme,
  type TraceInput,
} from '../../core/plot/layout';
import type { Range } from '../../core/plot/range';
import { sceneToSvg } from '../../core/plot/svg';
import { panRange, zoomRange } from '../../core/plot/viewport';
import { cycleStarts, snapPoints, type PointOptions, type SnapPoint } from '../../core/snap/points';
import { computeSnap, gridPoints, type SnapSettings } from '../../core/snap/snap';
import { formatSI } from '../../core/units/si';
import type { Annotation, FigureCycles } from '../../core/model/project';
import { annotationAt, resolveAnnotations } from '../../core/plot/annotations';
import { laneLevels, onWritten } from '../../core/plot/lanes';
import { spanAt, transitionLabel, transitions } from '../../core/signals/timing';
import type { AnnotateTool } from '../annotate';

export interface CursorInfo {
  t: number;
  y: number;
  panelId: string;
  unit: string;
}

export interface TimingInfo {
  delay: number;
  frequency: number;
  phaseDeg: number;
  periodic: boolean;
  /** Cycle grid of a timing signal (global time of cycle 0). */
  grid?: { period: number; origin: number };
}

export interface PlotViewProps {
  /** Visible traces (flat, for hit-testing and snapping). */
  traces: TraceInput[];
  /** Groups of the figure (decide the stacked panels); defaults to one group with all traces. */
  groups?: Array<GroupInput<TraceInput>>;
  mode: 'overlay' | 'stacked';
  xRange: Range;
  onXRangeChange(r: Range): void;
  yRanges: Record<string, Range | null>;
  onYRangeChange(panelId: string, r: Range | null): void;
  onFit(): void;
  theme: PlotTheme;
  showLegend?: boolean;
  onCursor?(info: CursorInfo | null): void;
  /** Click (without dragging) on a trace selects it; on empty space passes null. */
  onSelect?(signalId: string | null): void;
  /** Message drawn in the middle of an empty plot. */
  emptyMessage?: string;
  /** Horizontal moving of signals (all optional: omit to disable). */
  canMove?(id: string): boolean;
  getTiming?(id: string): TimingInfo | null;
  onMove?(id: string, delay: number, gestureKey: string): void;
  /** Timing signals: drag of the transition into a segment (global time), double-click on a bus cell. */
  onTransitionMove?(id: string, segment: number, t: number, gestureKey: string): void;
  onCellEdit?(id: string, segment: number): void;
  snap?: SnapSettings;
  /** Measurement cursors and how to move them. */
  cursors?: CursorSpec;
  onCursorMove?(kind: 't' | 'y', index: 0 | 1, value: number): void;
  axes?: FigureInputAxes;
  /** Title above all panels. */
  title?: FigureTitle;
  /** Double-click on an axis area: 'x' or a panel id (instead of fit-all). */
  onAxisDoubleClick?(axis: string): void;
  /** Clock cycles over the time axis. */
  cycles?: FigureCycles;
  /** Annotations of the figure, the selected one, and the placement tool (if any). */
  annotations?: Annotation[];
  selectedAnnotation?: string | null;
  annotateTool?: AnnotateTool | null;
  onAnnotationCreate?(a: Omit<Annotation, 'id'>): void;
  onAnnotationChange?(id: string, patch: Partial<Annotation>, key: string): void;
  onAnnotationSelect?(id: string | null): void;
  onAnnotationEdit?(id: string): void;
  /** Right-click: what is under the pointer (signal / annotation) and the data coordinates there. */
  onContextMenu?(info: { clientX: number; clientY: number; signalId: string | null; segment: number | null; annotationId: string | null; t: number | null; y: number | null; panelId: string | null; panelSignalId: string | null }): void;
}

type FigureInputAxes = { x?: AxisStyle; y?: Record<string, AxisStyle> };

type Drag =
  | { kind: 'pan'; startX: number; startY: number; startRange: Range; moved: boolean }
  | { kind: 'box'; startX: number; startY: number; curX: number; curY: number }
  | { kind: 'pinch'; startDist: number; startMid: number; startRange: Range }
  | { kind: 'cursor'; ck: 't' | 'y'; index: 0 | 1; targets: SnapPoint[]; levels: Array<{ v: number; label: string }> }
  | { kind: 'place'; tool: AnnotateTool; on: string | null; panelId: string; t0: number; y0: number; t1: number; y1: number; snapT: number[]; snapY: number[] }
  | { kind: 'annmove'; id: string; panelId: string; startX: number; startY: number; orig: Annotation; key: string; moved: boolean }
  | { kind: 'edge'; id: string; segment: number; t: number; key: string; startX: number; anchors: SnapPoint[]; targets: SnapPoint[]; moved: boolean }
  | {
      kind: 'move';
      id: string;
      key: string;
      startX: number;
      startDelay: number;
      anchors: SnapPoint[];
      targets: SnapPoint[];
      phaseStep?: { seconds: number; degrees: number };
      moved: boolean;
    };

interface Guide {
  t: number | null;
  label: string;
  x: number;
  y: number;
}

const WHEEL_STEP = 1.2;
let gestureCounter = 0;

export function PlotView(props: PlotViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [guide, setGuide] = useState<Guide | null>(null);
  const [hoverMovable, setHoverMovable] = useState(false);
  const [hoverCursor, setHoverCursor] = useState<'t' | 'y' | null>(null);
  /** Active pointers (for multi-touch pinch). */
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSize({ w: Math.max(200, Math.floor(width)), h: Math.max(150, Math.floor(height)) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const panels = useMemo(
    () => panelsForGroups(props.mode, props.groups ?? [{ id: 'all', traces: props.traces }], props.yRanges),
    [props.mode, props.traces, props.groups, props.yRanges],
  );

  const [preview, setPreview] = useState<Omit<Annotation, 'id'> | null>(null);
  const annList = useMemo(
    () => (preview ? [...(props.annotations ?? []), { ...preview, id: '__preview' }] : props.annotations),
    [props.annotations, preview],
  );
  const { scene, layout } = useMemo(
    () =>
      buildFigure({
        width: size.w,
        height: size.h,
        panels,
        xRange: props.xRange,
        xTitle: 'Time',
        showLegend: props.showLegend ?? true,
        theme: props.theme,
        cursors: props.cursors,
        axes: props.axes,
        title: props.title,
        annotations: annList,
        cycles: props.cycles,
        selectedAnnotation: props.selectedAnnotation,
      }),
    [size, panels, props.xRange, props.theme, props.showLegend, props.cursors, props.axes, props.title, props.cycles, annList, props.selectedAnnotation],
  );
  const resolvedAnns = useMemo(
    () => resolveAnnotations(props.annotations, layout, (id) => props.traces.find((t) => t.id === id)?.unit),
    [props.annotations, layout, props.traces],
  );
  const svg = useMemo(() => sceneToSvg(scene, `p${uid}-`), [scene, uid]);

  // Latest values for native event handlers.
  const live = useRef({ layout, props });
  live.current = { layout, props };

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { layout: l, props: p } = live.current;
      const { x, y } = localPos(el, e);
      const factor = e.deltaY > 0 ? WHEEL_STEP : 1 / WHEEL_STEP;
      if (e.shiftKey) {
        const panel = panelAt(l, y);
        if (panel && !panel.lane) p.onYRangeChange(panel.id, zoomRange(panel.yRange, factor, pxToY(panel, y)));
      } else {
        p.onXRangeChange(zoomRange(l.xRange, factor, pxToT(l, clampX(l, x))));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  /** Snap options of a signal: cycle starts only where they mean something. */
  const pointOptions = (sn: SnapSettings, tm: TimingInfo | null, cycles: boolean): PointOptions => ({
    edges: sn.edges,
    zeros: sn.zeros,
    peaks: sn.peaks,
    cycles: cycles && !!tm?.periodic,
    cycleStarts: tm?.periodic ? (a, b) => cycleStarts(tm, a, b) : undefined,
  });

  /** What a horizontal drag of signal `id` can snap to, one view width around the view: the other signals, t = 0, the time grid. */
  const dragTargets = (id: string, sn: SnapSettings): SnapPoint[] => {
    const [v0, v1] = layout.xRange;
    const r0 = v0 - (v1 - v0);
    const r1 = v1 + (v1 - v0);
    const targets: SnapPoint[] = [];
    for (const other of props.traces) {
      if (other.id === id) continue;
      const tm = props.getTiming?.(other.id) ?? null;
      const pts = snapPoints(other.signal, r0, r1, pointOptions(sn, tm, sn.period));
      for (const p of pts) targets.push({ ...p, label: `${p.label} · ${other.name}` });
      if (other.signal.extent) {
        targets.push({ t: other.signal.extent[0], group: 'cycle', label: `Start · ${other.name}`, signalId: other.id });
      }
    }
    targets.push({ t: 0, group: 'time-zero', label: 't = 0' });
    if (sn.grid) {
      const step = sn.gridStep ?? timeTicks(layout).minorStep;
      targets.push(...gridPoints(r0, r1, step).map((g) => ({ ...g, label: `Grid ${formatSI(g.t, 's')}` })));
    }
    return targets.sort((a, b) => a.t - b.t);
  };

  const startEdge = (hit: TransitionHit, x: number): Drag => {
    const sn = props.snap;
    const targets = sn?.enabled ? dragTargets(hit.id, sn) : [];
    const grid = props.getTiming?.(hit.id)?.grid;
    if (sn?.enabled && sn.grid && grid) {
      // The lane's own cycles too, so that the wave shorthand still applies after the drag.
      const [v0, v1] = layout.xRange;
      targets.push(...gridPoints(v0 - grid.origin, v1 - grid.origin, grid.period).map((g) => ({ ...g, t: grid.origin + g.t, label: `Cycle ${Math.round(g.t / grid.period)}` })));
      targets.sort((a, b) => a.t - b.t);
    }
    gestureCounter += 1;
    const anchor: SnapPoint = { t: hit.t, group: 'edge', label: hit.label };
    return { kind: 'edge', id: hit.id, segment: hit.segment, t: hit.t, key: `drag:${hit.id}:${gestureCounter}`, startX: x, anchors: [anchor], targets, moved: false };
  };

  const startMove = (id: string, x: number): Drag | null => {
    const timing = props.getTiming?.(id);
    const tr = props.traces.find((t) => t.id === id);
    if (!timing || !tr) return null;
    const sn = props.snap;
    const [v0, v1] = layout.xRange;
    const span = v1 - v0;
    const r0 = v0 - span;
    const r1 = v1 + span;
    const anchors: SnapPoint[] = [];
    const targets: SnapPoint[] = sn?.enabled ? dragTargets(id, sn) : [];
    if (sn?.enabled) {
      anchors.push(...snapPoints(tr.signal, r0, r1, pointOptions(sn, timing, sn.period || sn.grid), id));
      if (tr.signal.extent) anchors.push({ t: tr.signal.extent[0], group: 'cycle', label: 'Start', signalId: id });
    }
    const phaseStep =
      sn?.enabled && sn.phase && timing.periodic && sn.phaseStepDeg > 0
        ? { seconds: sn.phaseStepDeg / 360 / timing.frequency, degrees: sn.phaseStepDeg }
        : undefined;
    gestureCounter += 1;
    return {
      kind: 'move',
      id,
      key: `drag:${id}:${gestureCounter}`,
      startX: x,
      startDelay: timing.delay,
      anchors,
      targets,
      phaseStep,
      moved: false,
    };
  };

  const startPinch = () => {
    const [a, b] = [...pointers.current.values()];
    if (!a || !b) return;
    setGuide(null);
    setDrag({ kind: 'pinch', startDist: Math.max(PINCH_MIN_DX, Math.abs(a.x - b.x)), startMid: (a.x + b.x) / 2, startRange: props.xRange });
  };

  /** Snap targets for a cursor drag, collected once at the start of the gesture. */
  const startCursorDrag = (ck: 't' | 'y', index: 0 | 1): Drag => {
    const sn = props.snap;
    const [v0, v1] = layout.xRange;
    const targets: SnapPoint[] = [];
    const levels: Array<{ v: number; label: string }> = [{ v: 0, label: '0' }];
    if (sn?.enabled) {
      for (const tr of props.traces) {
        for (const p of snapPoints(tr.signal, v0, v1, { edges: sn.edges, zeros: sn.zeros, peaks: true, cycles: false })) {
          targets.push({ ...p, label: `${p.label} · ${tr.name}` });
        }
      }
      targets.push({ t: 0, group: 'time-zero', label: 't = 0' });
      if (sn.grid) {
        const step = sn.gridStep ?? timeTicks(layout).minorStep;
        targets.push(...gridPoints(v0, v1, step).map((g) => ({ ...g, label: `Grid ${formatSI(g.t, 's')}` })));
      }
    }
    const target = props.traces.find((t) => t.id === props.cursors?.yTraceId);
    if (target) {
      for (const f of target.signal.features(v0, v1, 2000).features) {
        if (f.kind === 'max') levels.push({ v: f.right, label: 'Peak' });
        else if (f.kind === 'min') levels.push({ v: f.right, label: 'Minimum' });
        else if (f.kind === 'jump') levels.push({ v: f.left, label: 'Level' }, { v: f.right, label: 'Level' });
      }
    }
    return { kind: 'cursor', ck, index, targets, levels };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const { x, y } = localPos(e.currentTarget, e);
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x, y });
    if (pointers.current.size === 2) {
      startPinch();
      return;
    }
    if (pointers.current.size > 2) return;
    if (e.shiftKey) {
      setDrag({ kind: 'box', startX: x, startY: y, curX: x, curY: y });
      return;
    }
    // Fingers are less precise than a mouse: larger grab zones for touch.
    const tol = e.pointerType === 'touch' ? 18 : 6;
    if (props.annotateTool && props.onAnnotationCreate) {
      const panel = panelAt(layout, y);
      if (panel && x >= layout.plotX && x <= layout.plotX + layout.plotW) {
        // Snap targets: signal features in view (times) and feature levels of the panel's signals.
        const cd = props.snap?.enabled ? startCursorDrag('t', 0) : null;
        const tv = cd?.kind === 'cursor' ? cd.targets.map((p) => p.t) : [];
        const lv: number[] = [];
        if (props.snap?.enabled) {
          for (const tr of props.traces.filter((t) => panel.traceIds.includes(t.id))) {
            for (const f of tr.signal.features(layout.xRange[0], layout.xRange[1], 2000).features) lv.push(f.left, f.right);
          }
        }
        const t = snapTo(pxToT(layout, x), tv, (8 * (layout.xRange[1] - layout.xRange[0])) / layout.plotW);
        const v = snapTo(pxToY(panel, y), lv, Math.abs(pxToY(panel, y + 8) - pxToY(panel, y)));
        const d: Drag = { kind: 'place', tool: props.annotateTool, on: panel.traceIds[0] ?? null, panelId: panel.id, t0: t, y0: v, t1: t, y1: v, snapT: tv, snapY: lv };
        setDrag(d);
        if (props.annotateTool !== 'text') setPreview(placed(d));
        return;
      }
    }
    const ah = props.onAnnotationSelect ? annotationAt(resolvedAnns, layout, x, y, tol) : null;
    if (ah) {
      props.onAnnotationSelect?.(ah.a.id);
      setDrag({ kind: 'annmove', id: ah.a.id, panelId: ah.panel.id, startX: x, startY: y, orig: ah.a, key: `drag:ann-${ah.a.id}-${++gestureCounter}`, moved: false });
      return;
    }
    if (props.selectedAnnotation) props.onAnnotationSelect?.(null);
    const ch = props.onCursorMove ? cursorHit(layout, props.cursors, x, y, tol) : null;
    if (ch) {
      setDrag(startCursorDrag(ch.kind, ch.index));
      return;
    }
    const edge = props.onTransitionMove ? transitionHit(layout, props.traces, x, y, tol) : null;
    if (edge && props.canMove?.(edge.id)) {
      props.onSelect?.(edge.id);
      setDrag(startEdge(edge, x));
      return;
    }
    const hit = hitTest(layout, props.traces, x, y, tol);
    if (hit && props.onMove && props.canMove?.(hit)) {
      props.onSelect?.(hit);
      const d = startMove(hit, x);
      if (d) {
        setDrag(d);
        return;
      }
    }
    setDrag({ kind: 'pan', startX: x, startY: y, startRange: props.xRange, moved: false });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const { x, y } = localPos(e.currentTarget, e);
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x, y });
    if (drag?.kind === 'pinch') {
      const [a, b] = [...pointers.current.values()];
      if (!a || !b) return;
      const dist = Math.max(PINCH_MIN_DX, Math.abs(a.x - b.x));
      const mid = (a.x + b.x) / 2;
      const r0 = drag.startRange;
      const span0 = r0[1] - r0[0];
      // Zoom around the time that was under the fingers' midpoint, then follow the midpoint.
      const anchor = r0[0] + ((clampX(layout, drag.startMid) - layout.plotX) / layout.plotW) * span0;
      const zoomed = zoomRange(r0, drag.startDist / dist, anchor);
      const span1 = zoomed[1] - zoomed[0];
      props.onXRangeChange(panRange(zoomed, (-(mid - drag.startMid) * span1) / layout.plotW));
      return;
    }
    reportCursor(layout, x, y, props);
    if (!drag) {
      const ch = props.onCursorMove ? cursorHit(layout, props.cursors, x, y) : null;
      const edge = !ch && props.onTransitionMove ? transitionHit(layout, props.traces, x, y) : null;
      // A transition gets the same pointer as a time cursor: a line that moves sideways.
      setHoverCursor(ch?.kind ?? (edge && props.canMove?.(edge.id) ? 't' : null));
      const hit = !ch && props.onMove ? hitTest(layout, props.traces, x, y) : null;
      setHoverMovable(!!hit && !!props.canMove?.(hit));
      return;
    }
    if (drag.kind === 'place') {
      const panel = layout.panels.find((p) => p.id === drag.panelId);
      if (!panel || drag.tool === 'text') return;
      const free = e.altKey;
      const thrT = (8 * (layout.xRange[1] - layout.xRange[0])) / layout.plotW;
      const t = free ? pxToT(layout, clampX(layout, x)) : snapTo(pxToT(layout, clampX(layout, x)), drag.snapT, thrT);
      const yy = Math.max(panel.y, Math.min(panel.y + panel.h, y));
      const v = free ? pxToY(panel, yy) : snapTo(pxToY(panel, yy), drag.snapY, Math.abs(pxToY(panel, yy + 8) - pxToY(panel, yy)));
      const d = { ...drag, t1: t, y1: v };
      setDrag(d);
      setPreview(placed(d));
      if (drag.tool === 'dim-t') setGuide({ t: null, label: `Δt = ${formatSI(Math.abs(t - drag.t0), 's', 4)}`, x, y });
      if (drag.tool === 'dim-y') setGuide({ t: null, label: `Δ = ${formatSI(Math.abs(v - drag.y0), '', 4)}`, x, y });
      return;
    }
    if (drag.kind === 'annmove') {
      const panel = layout.panels.find((p) => p.id === drag.panelId);
      if (!panel) return;
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 3) return;
      if (!drag.moved) setDrag({ ...drag, moved: true });
      const dt = pxToT(layout, x) - pxToT(layout, drag.startX);
      const dv = pxToY(panel, y) - pxToY(panel, drag.startY);
      const o = drag.orig;
      // An attached end stays at its edge; an arrow is then also held at the height of that signal.
      const held = (ref: unknown, t: Partial<Annotation>, v: Partial<Annotation>) => (ref ? (o.kind === 'arrow' ? {} : v) : { ...t, ...v });
      const single = o.kind === 'text' || o.kind === 'dim-y' ? o.a0 : o.a1;
      props.onAnnotationChange?.(drag.id, { ...held(o.a0, { t0: o.t0 + dt }, { y0: o.y0 + dv }), ...held(single, { t1: o.t1 + dt }, { y1: o.y1 + dv }) }, drag.key);
      return;
    }
    if (drag.kind === 'cursor') {
      const sn = props.snap;
      const free = !sn?.enabled || e.altKey;
      const thrPx = sn?.thresholdPx ?? 8;
      if (drag.ck === 't') {
        let t = pxToT(layout, clampX(layout, x));
        let label = '';
        if (!free) {
          const thr = (thrPx * (layout.xRange[1] - layout.xRange[0])) / layout.plotW;
          let best = thr;
          const raw = t;
          for (const p of drag.targets) {
            // Same tie-break as signal snapping: real features win over grid lines.
            const d = Math.abs(p.t - raw) + (p.group === 'grid' ? thr * 0.05 : 0);
            if (d < best) {
              best = d;
              label = p.label;
              t = p.t;
            }
          }
        }
        props.onCursorMove?.('t', drag.index, t);
        setGuide({ t: null, label: `Cursor ${drag.index + 1}: ${formatSI(t, 's', 6)}${label ? `   → ${label}` : ''}`, x, y });
      } else {
        const panel = props.cursors?.yTraceId ? layout.panels.find((p) => p.traceIds.includes(props.cursors!.yTraceId!)) : undefined;
        if (!panel) return;
        let v = pxToY(panel, Math.max(panel.y, Math.min(panel.y + panel.h, y)));
        let label = '';
        if (!free) {
          let best = thrPx;
          for (const lv of drag.levels) {
            const d = Math.abs(yToPx(panel, lv.v) - y);
            if (d < best) {
              best = d;
              v = lv.v;
              label = lv.label;
            }
          }
        }
        props.onCursorMove?.('y', drag.index, v);
        setGuide({ t: null, label: `Cursor ${drag.index === 0 ? 'A' : 'B'}: ${formatSI(v, '', 5)}${label ? `   → ${label}` : ''}`, x, y });
      }
      return;
    }
    const span = layout.xRange[1] - layout.xRange[0];
    if (drag.kind === 'pan') {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 3) return;
      if (!drag.moved) setDrag({ ...drag, moved: true });
      props.onXRangeChange(panRange(drag.startRange, (-(x - drag.startX) * span) / layout.plotW));
    } else if (drag.kind === 'edge') {
      if (!drag.moved && Math.abs(x - drag.startX) < 3) return;
      if (!drag.moved) setDrag({ ...drag, moved: true });
      const pxT = span / layout.plotW;
      const raw = (x - drag.startX) * pxT;
      const res = props.snap?.enabled && !e.altKey ? computeSnap(raw, drag.anchors, drag.targets, props.snap.thresholdPx * pxT, undefined, pxToT(layout, x)) : null;
      // A free drag lands on a round number below one pixel, so the segment table stays readable.
      const q = 10 ** Math.floor(Math.log10(pxT));
      const t = res?.target ? res.target.t : Number((Math.round((drag.t + raw) / q) * q).toPrecision(15));
      props.onTransitionMove?.(drag.id, drag.segment, t, drag.key);
      setGuide({ t: res?.target ? t : null, label: `t = ${formatSI(t, 's', 6)}${res?.target ? `   → ${res.target.label}` : e.altKey ? '   Snapping off (Alt)' : ''}`, x, y });
    } else if (drag.kind === 'move') {
      if (!drag.moved && Math.abs(x - drag.startX) < 3) return;
      if (!drag.moved) setDrag({ ...drag, moved: true });
      const raw = ((x - drag.startX) * span) / layout.plotW;
      const thr = ((props.snap?.thresholdPx ?? 8) * span) / layout.plotW;
      const res =
        props.snap?.enabled && !e.altKey
          ? computeSnap(raw, drag.anchors, drag.targets, thr, drag.phaseStep, pxToT(layout, x))
          : { delta: raw, target: null, anchor: null, label: undefined };
      props.onMove?.(drag.id, drag.startDelay + res.delta, drag.key);
      const what = res.target
        ? `${res.anchor?.label ?? ''} → ${res.target.label}`
        : (res.label ?? (e.altKey ? 'Snapping off (Alt)' : ''));
      setGuide({
        t: res.target ? res.target.t : null,
        label: `Δt ${res.delta >= 0 ? '+' : '−'}${formatSI(Math.abs(res.delta), 's')}${what ? `   ${what}` : ''}`,
        x,
        y,
      });
    } else {
      setDrag({ ...drag, curX: x, curY: y });
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    if (drag?.kind === 'pinch') {
      // Lifting one finger ends the pinch; the remaining finger does nothing until lifted.
      setDrag(null);
      return;
    }
    if (pointers.current.size > 0) return;
    if (drag?.kind === 'place') {
      setPreview(null);
      const a = placed(drag);
      const panel = layout.panels.find((p) => p.id === drag.panelId);
      const dx = Math.abs(tToPx(layout, drag.t1) - tToPx(layout, drag.t0));
      const dy = panel ? Math.abs(yToPx(panel, drag.y1) - yToPx(panel, drag.y0)) : 0;
      // A plain click does not create a marker: it must be dragged out.
      const big = drag.tool === 'dim-t' ? dx > 4 : drag.tool === 'dim-y' ? dy > 4 : Math.hypot(dx, dy) > 6;
      if (drag.tool === 'text') {
        const text = window.prompt('Annotation text (math markup allowed, e.g. v_{out}, \\omega):', '');
        if (text && text.trim()) props.onAnnotationCreate?.({ ...a, text: text.trim() });
      } else if (big) {
        props.onAnnotationCreate?.(a);
      }
      setDrag(null);
      setGuide(null);
      return;
    }
    if (drag?.kind === 'pan' && !drag.moved) {
      props.onSelect?.(hitTest(layout, props.traces, drag.startX, drag.startY));
    }
    if (drag?.kind === 'box') {
      const x0 = clampX(layout, Math.min(drag.startX, drag.curX));
      const x1 = clampX(layout, Math.max(drag.startX, drag.curX));
      if (x1 - x0 > 4) props.onXRangeChange([pxToT(layout, x0), pxToT(layout, x1)]);
      const panel = panelAt(layout, drag.startY);
      const yTop = Math.min(drag.startY, drag.curY);
      const yBot = Math.max(drag.startY, drag.curY);
      if (panel && !panel.lane && yBot - yTop > 4) {
        const lo = pxToY(panel, Math.min(yBot, panel.y + panel.h));
        const hi = pxToY(panel, Math.max(yTop, panel.y));
        if (hi > lo) props.onYRangeChange(panel.id, [lo, hi]);
      }
    }
    setDrag(null);
    setGuide(null);
  };

  const top = layout.panels[0]?.y ?? 0;
  const lastPanel = layout.panels[layout.panels.length - 1];
  const bottom = lastPanel ? lastPanel.y + lastPanel.h : size.h;
  const cls = [
    'plot-host',
    drag?.kind === 'pan' && drag.moved && 'panning',
    drag?.kind === 'move' && 'moving',
    (props.annotateTool || drag?.kind === 'place') && 'annotating',
    !drag && hoverMovable && 'can-move',
    (drag?.kind === 'cursor' ? drag.ck : drag?.kind === 'edge' ? 't' : !drag ? hoverCursor : null) === 't' && 'cursor-t',
    (drag?.kind === 'cursor' ? drag.ck : !drag ? hoverCursor : null) === 'y' && 'cursor-y',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={hostRef}
      className={cls}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(e) => {
        pointers.current.delete(e.pointerId);
        setDrag(null);
        setGuide(null);
      }}
      onPointerLeave={() => props.onCursor?.(null)}
      onContextMenu={(e) => {
        if (!props.onContextMenu) return;
        e.preventDefault();
        const { x, y } = localPos(e.currentTarget, e);
        const inside = x >= layout.plotX && x <= layout.plotX + layout.plotW;
        const panel = inside ? panelAt(layout, y) : null;
        const ah = props.onAnnotationSelect || props.onAnnotationEdit ? annotationAt(resolvedAnns, layout, x, y) : null;
        const seg = ah ? null : segmentHit(layout, props.traces, x, y);
        const hit = ah ? null : (seg?.id ?? hitTest(layout, props.traces, x, y, 8));
        props.onContextMenu({
          clientX: e.clientX,
          clientY: e.clientY,
          signalId: hit,
          segment: seg?.segment ?? null,
          annotationId: ah?.a.id ?? null,
          t: panel ? pxToT(layout, x) : null,
          y: panel ? pxToY(panel, y) : null,
          panelId: panel?.id ?? null,
          panelSignalId: panel?.traceIds[0] ?? null,
        });
      }}
      onDoubleClick={(e) => {
        const { x, y } = localPos(e.currentTarget, e);
        const ah = props.onAnnotationEdit ? annotationAt(resolvedAnns, layout, x, y) : null;
        if (ah) return props.onAnnotationEdit?.(ah.a.id);
        if (props.annotateTool) return;
        const seg = props.onCellEdit ? segmentHit(layout, props.traces, x, y) : null;
        if (seg?.state === 'bus') return props.onCellEdit?.(seg.id, seg.segment);
        const last = layout.panels[layout.panels.length - 1];
        if (props.onAxisDoubleClick && last && y > last.y + last.h && x >= layout.plotX) return props.onAxisDoubleClick('x');
        if (props.onAxisDoubleClick && x < layout.plotX) {
          const panel = panelAt(layout, y);
          if (panel?.lane) return; // no vertical axis to set
          if (panel) return props.onAxisDoubleClick(panel.id);
        }
        props.onFit();
      }}
    >
      <div className="plot-svg" dangerouslySetInnerHTML={{ __html: svg }} />
      {props.traces.length === 0 && props.emptyMessage && <div className="plot-empty">{props.emptyMessage}</div>}
      {(drag?.kind === 'box' || guide) && (
        <svg className="plot-overlay" width={size.w} height={size.h}>
          {drag?.kind === 'box' && (
            <rect
              x={Math.min(drag.startX, drag.curX)}
              y={Math.min(drag.startY, drag.curY)}
              width={Math.abs(drag.curX - drag.startX)}
              height={Math.abs(drag.curY - drag.startY)}
              className="zoom-box"
            />
          )}
          {guide?.t !== null && guide && (
            <line className="snap-guide" x1={tToPx(layout, guide.t)} x2={tToPx(layout, guide.t)} y1={top} y2={bottom} />
          )}
        </svg>
      )}
      {guide && (
        <div
          className="drag-tip"
          style={{ left: Math.min(guide.x + 14, size.w - 260), top: Math.max(4, guide.y - 34) }}
        >
          {guide.label}
        </div>
      )}
    </div>
  );
}

function localPos(el: HTMLElement, e: { clientX: number; clientY: number }) {
  const r = el.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function clampX(l: FigureLayout, x: number) {
  return Math.max(l.plotX, Math.min(l.plotX + l.plotW, x));
}

function reportCursor(l: FigureLayout, x: number, y: number, p: PlotViewProps) {
  if (!p.onCursor) return;
  const panel = panelAt(l, y);
  if (!panel || x < l.plotX || x > l.plotX + l.plotW) {
    p.onCursor(null);
    return;
  }
  const lane = panel.lane && p.traces.find((t) => t.id === panel.traceIds[0]);
  const units = new Set(p.traces.filter((t) => panel.traceIds.includes(t.id)).map((t) => t.unit));
  p.onCursor({
    t: pxToT(l, x),
    // A lane has no vertical scale: its readout is the signal's value at that time.
    y: lane ? lane.signal.value(pxToT(l, x)) : pxToY(panel, y),
    panelId: panel.id,
    unit: units.size === 1 ? [...units][0]! : '',
  });
}

/** Nearest candidate within `thr`, else the raw value. */
function snapTo(raw: number, candidates: number[], thr: number): number {
  let best = raw;
  let bd = thr;
  for (const c of candidates) {
    const d = Math.abs(c - raw);
    if (d < bd) {
      bd = d;
      best = c;
    }
  }
  return best;
}

/** The annotation a placement drag describes. */
function placed(d: Extract<Drag, { kind: 'place' }>): Omit<Annotation, 'id'> {
  const base = { on: d.on, text: '', color: '#1c2330' };
  switch (d.tool) {
    case 'text':
      return { ...base, kind: 'text', t0: d.t0, y0: d.y0, t1: d.t0, y1: d.y0 };
    case 'arrow':
      return { ...base, kind: 'arrow', t0: d.t0, y0: d.y0, t1: d.t1, y1: d.y1 };
    case 'dim-t':
      return { ...base, kind: 'dim-t', t0: Math.min(d.t0, d.t1), t1: Math.max(d.t0, d.t1), y0: d.y0, y1: d.y0 };
    case 'dim-y':
      return { ...base, kind: 'dim-y', t0: d.t0, t1: d.t0, y0: Math.min(d.y0, d.y1), y1: Math.max(d.y0, d.y1) };
  }
}

/**
 * Pinch zoom uses the horizontal finger distance, floored: two fingers placed one above
 * the other (tiny horizontal distance) would otherwise give huge zoom factors.
 */
const PINCH_MIN_DX = 48;

/** Nearest trace within `tol` px of the pointer (vertical distance, or on a vertical edge). */
function hitTest(l: FigureLayout, traces: TraceInput[], x: number, y: number, tol = 6): string | null {
  const panel = panelAt(l, y);
  if (!panel || x < l.plotX || x > l.plotX + l.plotW) return null;
  const t = pxToT(l, x);
  const pxT = (l.xRange[1] - l.xRange[0]) / l.plotW;
  let best: string | null = null;
  let bestD = tol;
  for (const tr of traces) {
    if (!panel.traceIds.includes(tr.id)) continue;
    const v = tr.signal.value(t);
    if (panel.lane && tr.lane) {
      // On its level, on an edge, or anywhere in a cell.
      const { top, bottom } = panel.lane;
      if (y < top - tol || y > bottom + tol) return null;
      if (tr.signal.states) return onWritten(tr.signal, t, bottom - y, bottom - top, tol) ? tr.id : null;
      const cell = tr.lane.display === 'bus' || Number.isNaN(v);
      const level = v >= laneLevels(tr.signal, tr.lane).threshold ? top : bottom;
      const edge = () => tr.signal.features(t - (tol / 2) * pxT, t + (tol / 2) * pxT, 50).features.some((f) => f.kind === 'jump');
      return cell || Math.abs(level - y) <= tol || edge() ? tr.id : null;
    }
    const d = Number.isNaN(v) ? Infinity : Math.abs(yToPx(panel, v) - y);
    if (d < bestD) {
      bestD = d;
      best = tr.id;
    }
    // Vertical edges: a jump within ±3 px whose span covers the pointer.
    const e = tol / 2;
    for (const f of tr.signal.features(t - e * pxT, t + e * pxT, 50).features) {
      if (f.kind !== 'jump') continue;
      const ya = yToPx(panel, f.left);
      const yb = yToPx(panel, f.right);
      if (y >= Math.min(ya, yb) - e && y <= Math.max(ya, yb) + e && bestD > 0.5) {
        bestD = 0.5;
        best = tr.id;
      }
    }
  }
  return best;
}

/** The timing signal whose lane is under the pointer (anywhere between its rows). */
function writtenLane(l: FigureLayout, traces: TraceInput[], x: number, y: number, tol: number) {
  const panel = panelAt(l, y);
  if (!panel?.lane || x < l.plotX || x > l.plotX + l.plotW || y < panel.lane.top - tol || y > panel.lane.bottom + tol) return null;
  const tr = traces.find((t) => t.id === panel.traceIds[0]);
  return tr?.lane && tr.signal.states ? { id: tr.id, states: tr.signal.states } : null;
}

interface TransitionHit {
  id: string;
  segment: number;
  t: number;
  label: string;
}

/** Nearest visible transition of a timing signal within `tol` px. */
function transitionHit(l: FigureLayout, traces: TraceInput[], x: number, y: number, tol = 6): TransitionHit | null {
  const lane = writtenLane(l, traces, x, y, tol);
  if (!lane) return null;
  let best: TransitionHit | null = null;
  let bd = tol;
  for (const e of transitions(lane.states)) {
    const d = Math.abs(tToPx(l, e.t) - x);
    if (d > bd) continue;
    bd = d;
    best = { id: lane.id, segment: e.index, t: e.t, label: transitionLabel(e) };
  }
  return best;
}

/** Segment of a timing signal under the pointer. */
function segmentHit(l: FigureLayout, traces: TraceInput[], x: number, y: number) {
  const lane = writtenLane(l, traces, x, y, 4);
  const s = lane && spanAt(lane.states, pxToT(l, x));
  return s ? { id: lane.id, segment: s.index, state: s.state } : null;
}

/** Cursor line under the pointer (within `tol` px; time cursors first). */
function cursorHit(l: FigureLayout, c: CursorSpec | undefined, x: number, y: number, tol = 6): { kind: 't' | 'y'; index: 0 | 1 } | null {
  if (!c) return null;
  const first = l.panels[0];
  const last = l.panels[l.panels.length - 1];
  if (!first || !last || y < first.y - 2 || y > last.y + last.h + 2) return null;
  for (const i of [0, 1] as const) {
    const t = c.t[i];
    if (t != null && Math.abs(tToPx(l, t) - x) <= tol) return { kind: 't', index: i };
  }
  const panel = c.yTraceId ? l.panels.find((p) => p.traceIds.includes(c.yTraceId!)) : undefined;
  if (panel && x >= panel.x && x <= panel.x + panel.w) {
    for (const i of [0, 1] as const) {
      const v = c.y[i];
      if (v != null && Math.abs(yToPx(panel, v) - y) <= tol) return { kind: 'y', index: i };
    }
  }
  return null;
}
