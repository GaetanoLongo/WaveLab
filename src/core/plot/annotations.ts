/**
 * Annotations drawn into the scene (screen and exports): text labels, arrows and
 * dimension markers (Δt / ΔV) in data coordinates of the panel of their signal.
 */

import type { Annotation, Connector } from '../model/project';
import { parseMath, plainText } from './mathtext';
import { formatSI } from '../units/si';
import { tToPx, yToPx, type FigureLayout, type PanelLayout } from './layout';
import type { SceneItem } from './scene';

export interface ResolvedAnnotation {
  a: Annotation;
  panel: PanelLayout;
  /** Arrows: panel of the head, when it is attached to a signal of another one. */
  panel1?: PanelLayout;
  unit: string;
}

/** Panel and vertical unit of each annotation (its signal's panel, else the first panel). */
export function resolveAnnotations(anns: Annotation[] | undefined, l: FigureLayout, unitOf: (id: string) => string | undefined): ResolvedAnnotation[] {
  if (!anns?.length || !l.panels.length) return [];
  return anns.flatMap((a) => {
    const of = (id: string) => l.panels.find((p) => p.traceIds.includes(id));
    const panel = (a.on && of(a.on)) || l.panels[0]!;
    if (a.kind === 'arrow' && (a.a0 || a.a1)) {
      // Each attached end is in the panel of its own signal; without it (hidden) there is nothing to point at.
      const p0 = a.a0 ? of(a.a0.signal) : panel;
      const p1 = a.a1 ? of(a.a1.signal) : panel;
      return p0 && p1 ? [{ a, panel: p0, ...(p1 !== p0 ? { panel1: p1 } : {}), unit: '' }] : [];
    }
    const unit = (a.on && unitOf(a.on)) || '';
    // A gap mark is part of its lane.
    if (a.kind === 'gap' && !(panel.lane && panel.traceIds.includes(a.on!))) return [];
    return [{ a, panel, unit }];
  });
}

/** Text of an annotation, with the time between its ends for "{Δt}" (after "_" or "^" that is an ordinary index). */
export function annotationText(a: Annotation): string {
  if (a.kind !== 'arrow' && a.kind !== 'dim-t') return a.text;
  return a.text.replace(/(?<![_^])\{Δt\}/g, () => formatSI(Math.abs(a.t1 - a.t0), 's', 4));
}

/** Automatic label of a dimension marker. */
export function dimensionLabel(a: Annotation, unit: string): string {
  if (a.text.trim()) return annotationText(a);
  if (a.kind === 'dim-t') return `Δt = ${formatSI(Math.abs(a.t1 - a.t0), 's', 4)}`;
  const sym = unit === 'V' ? 'ΔV' : unit === 'A' ? 'ΔI' : 'Δy';
  return `${sym} = ${formatSI(Math.abs(a.y1 - a.y0), unit, 4)}`;
}

/** Pixel geometry of an annotation (for drawing and hit-testing). */
export function annotationPx(r: ResolvedAnnotation, l: FigureLayout) {
  const { a, panel } = r;
  const x0 = tToPx(l, a.t0);
  if (a.kind === 'gap') return { x0, y0: panel.lane!.top, x1: x0, y1: panel.lane!.bottom };
  const y0 = yToPx(panel, a.y0);
  if (a.kind === 'dim-t') return { x0, y0, x1: tToPx(l, a.t1), y1: y0 };
  if (a.kind === 'dim-y') return { x0, y0, x1: x0, y1: yToPx(panel, a.y1) };
  return { x0, y0, x1: tToPx(l, a.t1), y1: yToPx(r.panel1 ?? panel, a.y1) };
}

/** Line of a connector (flat x, y list) and the place of its label. Curves follow WaveDrom. */
export function connectorPx(shape: Connector, g: { x0: number; y0: number; x1: number; y1: number }): { points: number[]; labelX: number; labelY: number } {
  const { x0, y0, x1, y1 } = g;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const bezier = (ax: number, ay: number, bx: number, by: number) => {
    const out: number[] = [];
    for (let i = 0; i <= 24; i++) {
      const u = i / 24;
      const [p, q, r] = [3 * (1 - u) ** 2 * u, 3 * (1 - u) * u * u, u ** 3];
      out.push(x0 + dx * (p * ax + q * bx + r), y0 + dy * (p * ay + q * by + r));
    }
    return out;
  };
  const mid = { labelX: x0 + dx / 2, labelY: y0 + dy / 2 };
  switch (shape) {
    case '~':
      return { points: bezier(0.7, 0, 0.3, 1), ...mid };
    case '-~':
      return { points: bezier(0.7, 0, 1, 1), ...mid, labelX: x0 + dx * 0.75 };
    case '~-':
      return { points: bezier(0, 0, 0.3, 1), ...mid, labelX: x0 + dx * 0.25 };
    case '-|':
      return { points: [x0, y0, x1, y0, x1, y1], ...mid, labelX: x1 };
    case '|-':
      return { points: [x0, y0, x0, y1, x1, y1], ...mid, labelX: x0 };
    case '-|-':
      return { points: [x0, y0, x0 + dx / 2, y0, x0 + dx / 2, y1, x1, y1], ...mid };
    default:
      return { points: [x0, y0, x1, y1], ...mid };
  }
}

/** Arrow drawn as a connector: its line, heads and label (left out when it is out of view). */
export function connectorItems(r: ResolvedAnnotation, l: FigureLayout, fsBase: number, baseW: number, bg?: string, clipId?: string): SceneItem[] {
  const { a } = r;
  const w = baseW * (a.width ?? 1);
  const fs = fsBase * (a.size ?? 1);
  const { points, labelX, labelY } = connectorPx(a.shape!, annotationPx(r, l));
  const items: SceneItem[] = [{ type: 'path', polylines: [points], stroke: a.color, width: w, dash: 'solid' }];
  const hs = Math.max(6, fsBase * 0.6);
  /** Direction from the nearest point that is not the end itself. */
  const end = (at: number, step: number) => {
    let i = at + step;
    while (i > 0 && i < points.length - 2 && Math.hypot(points[at]! - points[i]!, points[at + 1]! - points[i + 1]!) < 0.5) i += step;
    head(items, points[at]!, points[at + 1]!, points[at]! - points[i]!, points[at + 1]! - points[i + 1]!, hs, a.color, w);
  };
  const heads = a.heads ?? 'end';
  if (heads === 'end' || heads === 'both') end(points.length - 2, -2);
  if (heads === 'start' || heads === 'both') end(0, 2);
  if (clipId) for (const it of items) if (it.type === 'path') it.clipId = clipId;
  const text = annotationText(a);
  if (text.trim() && labelX >= l.plotX && labelX <= l.plotX + l.plotW) {
    // Its own line runs behind the text, but the backing must not cut into the lanes above and below.
    const { y, size, box } = labelBetweenLanes(l, text, labelY, fs * 0.92, 0.8 * baseW);
    haloText(items, bg, { type: 'text', x: labelX, y, text, size, fill: a.color, anchor: 'middle', baseline: 'middle' }, 1, box);
  }
  return items;
}

/**
 * Place of a label at `y` between timing lanes: its letters centred there, moved, and made up to 15 % smaller, so that its letters fit between the
 * nearest levels (1 and 0) of the lanes, whose strokes reach `pad` px. `box` is the top and bottom of its
 * backing: the letters and 2 px, within that free height. A label too large for it stays as it is, without `box`.
 */
export function labelBetweenLanes(l: Pick<FigureLayout, 'panels'>, text: string, y: number, size: number, pad: number): { y: number; size: number; box?: [number, number] } {
  let lo = -Infinity;
  let hi = Infinity;
  for (const p of l.panels) {
    for (const level of p.lane ? [p.lane.top, p.lane.bottom] : []) {
      if (level <= y) lo = Math.max(lo, level + pad);
      else hi = Math.min(hi, level - pad);
    }
  }
  // Extent of the letters around y (in sizes), as svg.ts places them: an index hangs lower or stands higher.
  const runs = parseMath(text);
  const up = runs.some((r) => r.shift === 'sup') ? 0.57 : 0.38;
  const down = runs.some((r) => r.shift === 'sub') ? 0.65 : 0.38;
  const s = Math.min(size, (hi - lo) / (up + down));
  if (s < 0.85 * size) return { y, size };
  const at = Math.min(Math.max(y + ((up - down) / 2) * s, lo + up * s), hi - down * s);
  return { y: at, size: s, box: [Math.max(lo, at - up * s - 2), Math.min(hi, at + down * s + 2)] };
}

/** Open arrowhead at (x, y) pointing along (dx, dy). */
function head(items: SceneItem[], x: number, y: number, dx: number, dy: number, size: number, color: string, w: number) {
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const s = size;
  const p = [x - ux * s - uy * s * 0.45, y - uy * s + ux * s * 0.45, x, y, x - ux * s + uy * s * 0.45, y - uy * s - ux * s * 0.45];
  items.push({ type: 'path', polylines: [p], stroke: color, width: w, dash: 'solid' });
}

/** Gap mark: two slanted wavy strokes over the lane, with the background between them. */
export function gapItems(r: ResolvedAnnotation, l: FigureLayout, bg: string, width: number): SceneItem[] {
  const { panel } = r;
  const x = tToPx(l, r.a.t0);
  if (x < l.plotX || x > l.plotX + l.plotW) return [];
  const over = Math.min(2, panel.lane!.top - panel.y);
  const top = panel.lane!.top - over;
  const h = panel.lane!.bottom + over - top;
  const half = Math.max(2.5, h * 0.12);
  const N = 12;
  const stroke = (dx: number) =>
    Array.from({ length: N + 1 }, (_, i) => {
      const u = i / N;
      return [x + dx + half * (1 - 2 * u) - half * 0.9 * Math.sin(2 * Math.PI * u), top + h * u];
    });
  const a = stroke(-half);
  const b = stroke(half);
  return [
    ...(bg === 'none' ? [] : [{ type: 'poly' as const, points: [...a, ...[...b].reverse()].flat(), fill: bg }]),
    { type: 'path', polylines: [a.flat(), b.flat()], stroke: r.a.color, width, dash: 'solid' },
  ];
}

/** Rough text width in px (0.56 em per character of the visible text). */
export function textWidthPx(text: string, size: number): number {
  return plainText(text).length * size * 0.56;
}

/**
 * Label that fits in `maxPx`: the text itself, else without its leading word (so “0x48 'H'”
 * becomes “'H'”), else truncated with an ellipsis, else nothing.
 */
export function fitLabel(text: string, maxPx: number, size: number): string {
  if (textWidthPx(text, size) <= maxPx) return text;
  const words = text.split(' ');
  for (let i = 1; i < words.length; i++) {
    const t = words.slice(i).join(' ');
    if (textWidthPx(t, size) <= maxPx) return t;
  }
  const plain = plainText(text);
  const chars = Math.floor(maxPx / (size * 0.56)) - 1;
  return chars >= 2 && plain === text ? `${text.slice(0, chars)}…` : '';
}

/** Text with a plot-coloured backing (`box`: its top and bottom, if not the usual ones) so grid lines and traces do not run through it. */
function haloText(items: SceneItem[], bg: string | undefined, t: Extract<SceneItem, { type: 'text' }>, opacity = 0.85, box?: [number, number]) {
  if (bg && t.text) {
    const w = textWidthPx(t.text, t.size) + 4;
    const h = t.size * 1.2;
    const x = t.anchor === 'start' ? t.x - 2 : t.anchor === 'end' ? t.x - w + 2 : t.x - w / 2;
    const y = t.baseline === 'top' ? t.y : t.baseline === 'bottom' ? t.y - h : t.y - h / 2;
    items.push({ type: 'rect', x, y: box ? box[0] : y, w, h: box ? box[1] - box[0] : h, fill: bg, opacity });
  }
  items.push(t);
}

/** Label of a Δt dimension as far as it fits between the arrowheads. */
export function dimensionText(r: ResolvedAnnotation, l: FigureLayout, fsBase: number): string {
  const { x0, x1 } = annotationPx(r, l);
  const fs = fsBase * (r.a.size ?? 1);
  return fitLabel(dimensionLabel(r.a, r.unit), Math.abs(x1 - x0) - 2 * Math.max(6, fs * 0.6) - 4, fs * 0.92);
}

/** Line of an annotation as a flat x, y list. */
const linePx = (a: Annotation, g: { x0: number; y0: number; x1: number; y1: number }) => (a.kind === 'arrow' && a.shape ? connectorPx(a.shape, g).points : [g.x0, g.y0, g.x1, g.y1]);

export function drawAnnotations(items: SceneItem[], list: ResolvedAnnotation[], l: FigureLayout, fsBase: number, lineScale = 1, selectedId?: string | null, bg?: string, clipId?: string) {
  const baseW = 1.3 * lineScale;
  // Short markers (1-2 characters: S, A, P of the serial protocols) that would land on a label or
  // another marker are left out; zooming in makes room for them again.
  const placed: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
  const hit = (r: { x0: number; x1: number; y0: number; y1: number }) => placed.some((p) => r.x0 < p.x1 && p.x0 < r.x1 && r.y0 < p.y1 && p.y0 < r.y1);
  for (const r of list) {
    const { a } = r;
    const w = baseW * (a.width ?? 1);
    const fs = fsBase * (a.size ?? 1);
    const hs = Math.max(6, fs * 0.6);
    const g = annotationPx(r, l);
    if (a.id === selectedId) {
      // Selection halo.
      items.push({ type: 'path', polylines: [linePx(a, g)], ...(a.shape && clipId ? { clipId } : {}), stroke: '#0b6bcb', width: 8, dash: 'solid', opacity: 0.18 });
    }
    switch (a.kind) {
      case 'gap':
        items.push(...gapItems(r, l, bg ?? 'none', w * 0.85));
        break;
      case 'text': {
        const label = a.text || 'Text';
        const box = { x0: g.x0 - 2, x1: g.x0 + textWidthPx(label, fs) + 2, y0: g.y0 - fs * 0.6, y1: g.y0 + fs * 0.6 };
        const marker = label.length <= 2;
        if (marker && a.id !== selectedId && hit(box)) break;
        placed.push(box);
        haloText(items, bg, { type: 'text', x: g.x0, y: g.y0, text: label, size: fs, fill: a.color, anchor: 'start', baseline: 'middle' });
        break;
      }
      case 'arrow': {
        if (a.shape) {
          items.push(...connectorItems(r, l, fsBase, baseW, bg, clipId));
          break;
        }
        const text = annotationText(a);
        items.push({ type: 'line', x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1, stroke: a.color, width: w });
        head(items, g.x1, g.y1, g.x1 - g.x0, g.y1 - g.y0, hs, a.color, w);
        if (text) {
          // Label beyond the tail, on the side away from the head.
          const left = g.x1 > g.x0;
          haloText(items, bg, {
            type: 'text',
            x: g.x0 + (left ? -4 : 4),
            y: g.y0,
            text,
            size: fs,
            fill: a.color,
            anchor: left ? 'end' : 'start',
            baseline: 'middle',
          });
        }
        break;
      }
      case 'dim-t': {
        const ext = hs * 0.9;
        items.push({ type: 'line', x1: g.x0, y1: g.y0 - ext, x2: g.x0, y2: g.y0 + ext, stroke: a.color, width: w });
        items.push({ type: 'line', x1: g.x1, y1: g.y0 - ext, x2: g.x1, y2: g.y0 + ext, stroke: a.color, width: w });
        items.push({ type: 'line', x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y0, stroke: a.color, width: w });
        head(items, g.x0, g.y0, g.x0 - g.x1, 0, hs, a.color, w);
        head(items, g.x1, g.y0, g.x1 - g.x0, 0, hs, a.color, w);
        const dl = dimensionText(r, l, fsBase);
        if (dl) {
          const wl = textWidthPx(dl, fs * 0.92);
          placed.push({ x0: (g.x0 + g.x1) / 2 - wl / 2, x1: (g.x0 + g.x1) / 2 + wl / 2, y0: g.y0 - 4 - fs, y1: g.y0 - 4 });
        }
        haloText(items, bg, { type: 'text', x: (g.x0 + g.x1) / 2, y: g.y0 - 4, text: dl, size: fs * 0.92, fill: a.color, anchor: 'middle', baseline: 'bottom' });
        break;
      }
      case 'dim-y': {
        const ext = hs * 0.9;
        items.push({ type: 'line', x1: g.x0 - ext, y1: g.y0, x2: g.x0 + ext, y2: g.y0, stroke: a.color, width: w });
        items.push({ type: 'line', x1: g.x0 - ext, y1: g.y1, x2: g.x0 + ext, y2: g.y1, stroke: a.color, width: w });
        items.push({ type: 'line', x1: g.x0, y1: g.y0, x2: g.x0, y2: g.y1, stroke: a.color, width: w });
        head(items, g.x0, g.y0, 0, g.y0 - g.y1, hs, a.color, w);
        head(items, g.x0, g.y1, 0, g.y1 - g.y0, hs, a.color, w);
        haloText(items, bg, { type: 'text', x: g.x0 + ext + 3, y: (g.y0 + g.y1) / 2, text: dimensionLabel(a, r.unit), size: fs * 0.92, fill: a.color, anchor: 'start', baseline: 'middle' });
        break;
      }
    }
  }
}

/** Annotation under the pointer (within `tol` px of its line or text start). */
export function annotationAt(list: ResolvedAnnotation[], l: FigureLayout, x: number, y: number, tol = 6): ResolvedAnnotation | null {
  let best: ResolvedAnnotation | null = null;
  let bestD = tol;
  for (const r of list) {
    const g = annotationPx(r, l);
    let d: number;
    if (r.a.kind === 'text') {
      // Rough text box: starts at the anchor, ~0.6 em per character.
      const wTxt = Math.max(20, (r.a.text || 'Text').length * 7);
      d = x >= g.x0 - 2 && x <= g.x0 + wTxt && Math.abs(y - g.y0) <= 9 ? 0 : Infinity;
    } else {
      const p = linePx(r.a, g);
      d = Infinity;
      for (let i = 0; i + 3 < p.length; i += 2) {
        const dx = p[i + 2]! - p[i]!;
        const dy = p[i + 3]! - p[i + 1]!;
        const len2 = dx * dx + dy * dy;
        const u = len2 > 0 ? Math.max(0, Math.min(1, ((x - p[i]!) * dx + (y - p[i + 1]!) * dy) / len2)) : 0;
        d = Math.min(d, Math.hypot(x - (p[i]! + u * dx), y - (p[i + 1]! + u * dy)));
      }
    }
    if (d <= bestD) {
      bestD = d;
      best = r;
    }
  }
  return best;
}
