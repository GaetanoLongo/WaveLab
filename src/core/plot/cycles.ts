/** Cycle grid of a figure: dotted lines at the clock cycles, and their numbers and captions above and below the plots. */

import type { CycleLabels, FigureCycles } from '../model/project';
import { tToPx, type FigureLayout, type PlotTheme } from './layout';
import { estimateWidth } from './mathtext';
import type { SceneItem } from './scene';

/** Lines closer together than this (px) are not drawn. */
const MIN_SPACING = 4;

const numbered = (l: CycleLabels) => l.tick !== undefined || l.tock !== undefined;
const numberRow = (fs: number) => Math.round(fs * 1.45);
const captionRow = (fs: number) => Math.round(fs * 1.7);

/** Height (px) of the bands for the numbers and captions above and below the plots. */
export function cycleBands(c: FigureCycles | undefined, fs: number): { head: number; foot: number } {
  const band = (l: CycleLabels | undefined) => (l ? (numbered(l) ? numberRow(fs) : 0) + (l.text?.trim() ? captionRow(fs) : 0) : 0);
  return { head: band(c?.head), foot: band(c?.foot) };
}

/** Pixel positions of the cycle starts in view (empty when they are too dense). */
export function cycleLines(c: FigureCycles | undefined, l: FigureLayout): number[] {
  if (!c) return [];
  const [t0, t1] = l.xRange;
  if (!((c.period / (t1 - t0)) * l.plotW >= MIN_SPACING)) return [];
  const out: number[] = [];
  for (let k = Math.ceil((t0 - c.origin) / c.period - 1e-6); k <= (t1 - c.origin) / c.period + 1e-6; k++) out.push(tToPx(l, c.origin + k * c.period));
  return out;
}

export const cycleLine = (x: number, y1: number, y2: number, th: PlotTheme): SceneItem => ({
  type: 'line', x1: x, y1, x2: x, y2, stroke: th.gridMajor, width: 1, dash: 'dotted', opacity: Math.min(1, th.gridMajorOpacity * 2.2),
});

/** Numbers of the cycles in view, thinned out where they would touch each other. */
function numbers(c: FigureCycles, s: CycleLabels, l: FigureLayout, size: number): Array<{ x: number; text: string }> {
  const [t0, t1] = l.xRange;
  const px = (c.period / (t1 - t0)) * l.plotW;
  if (!(px > 0)) return [];
  const kinds = [[s.tick, 0], [s.tock, 0.5]] as const;
  const last = Math.floor((t1 - c.origin) / c.period + 1e-6);
  const first = Math.max(0, Math.ceil((t0 - c.origin) / c.period - 1 - 1e-6));
  if (last < first) return [];
  const widest = Math.max(...kinds.map(([n]) => (n === undefined ? 0 : Math.max(...[first, last].map((k) => estimateWidth(String(n + k), size))))));
  // Numbers on the lines and between them share one row.
  const need = (widest + size * 0.5) * (s.tick !== undefined && s.tock !== undefined ? 2 : 1);
  const every = s.every ?? 1;
  let step = every;
  for (let i = 0; step * px < need; i++) step = every * [1, 2, 5][i % 3]! * 10 ** Math.floor(i / 3);
  const out: Array<{ x: number; text: string }> = [];
  for (const [n, half] of kinds) {
    if (n === undefined) continue;
    for (let k = first + ((((-n - first) % step) + step) % step); k <= last; k += step) {
      const t = c.origin + (k + half) * c.period;
      const x = tToPx(l, t);
      if (x >= l.plotX - 0.5 && x <= l.plotX + l.plotW + 0.5) out.push({ x, text: String(n + k) });
    }
  }
  return out;
}

/** Numbers and captions above and below the plots. */
export function cycleLabelItems(c: FigureCycles | undefined, l: FigureLayout, th: PlotTheme): Array<Extract<SceneItem, { type: 'text' }>> {
  if (!c || !l.cycles) return [];
  const fs = th.fontSize;
  const size = fs * 0.92;
  const out: Array<Extract<SceneItem, { type: 'text' }>> = [];
  const row = (s: CycleLabels | undefined, top: number, above: boolean) => {
    if (!s) return;
    const text = s.text?.trim();
    const rows = above ? [!!text && 'text', numbered(s) && 'numbers'] : [numbered(s) && 'numbers', !!text && 'text'];
    let y = top;
    for (const r of rows) {
      if (r === 'text') {
        const w = estimateWidth(text!, fs * 1.1);
        out.push({ type: 'text', x: l.plotX + l.plotW / 2, y: y + captionRow(fs) / 2, text: text!, size: fs * 1.1 * Math.min(1, l.plotW / w), fill: th.text, anchor: 'middle', baseline: 'middle' });
        y += captionRow(fs);
      } else if (r === 'numbers') {
        for (const n of numbers(c, s, l, size)) out.push({ type: 'text', x: n.x, y: y + numberRow(fs) / 2, text: n.text, size, fill: th.mutedText, anchor: 'middle', baseline: 'middle' });
        y += numberRow(fs);
      }
    }
  };
  row(c.head, l.cycles.headTop, true);
  row(c.foot, l.cycles.footTop, false);
  return out;
}
