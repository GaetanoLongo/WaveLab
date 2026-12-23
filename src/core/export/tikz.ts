/**
 * TikZ / pgfplots export: the figure as LaTeX source (a standalone document or a
 * snippet for \input). Panels become a pgfplots groupplot sharing the time axis;
 * traces are \addplot coordinates sampled exactly (vertical edges kept); unit
 * prefixes, axis titles, log axes, legends and annotations follow the screen.
 * Requires: pgfplots (groupplots library), TikZ arrows.meta.
 */

import { annotationText, connectorItems, dimensionLabel, dimensionText, gapItems, resolveAnnotations } from '../plot/annotations';
import { cycleLabelItems, cycleLine, cycleLines } from '../plot/cycles';
import { computeLayout, cycleGap, laneBrackets, laneName, laneScene, timeTicks, type FigureInput } from '../plot/layout';
import { SYMBOLS, parseMath } from '../plot/mathtext';
import type { SceneItem } from '../plot/scene';
import { sampleSignal } from '../plot/sampler';
import { niceTicks } from '../plot/ticks';
import { prefixFactorFor } from '../units/si';

export interface TikzOptions {
  /** Complete document (\documentclass{standalone}) or only the tikzpicture. */
  standalone: boolean;
  /** Samples per trace across the plot width. */
  samples: number;
}

// Unicode symbol → LaTeX math command (from the label markup table).
const TEX_OF = new Map<string, string>();
for (const [name, ch] of Object.entries(SYMBOLS)) if (/^[A-Za-z]+$/.test(name) && ch.trim() && !TEX_OF.has(ch)) TEX_OF.set(ch, `\\${name}`);
TEX_OF.set('°', '^\\circ');
TEX_OF.set('µ', '\\mu');
TEX_OF.set('−', '-');
const ACCENT_TEX: Record<string, string> = { '̂': 'hat', '̄': 'bar', '̅': 'overline', '̇': 'dot', '̈': 'ddot', '̃': 'tilde', '⃗': 'vec' };

function escapeText(s: string): string {
  let out = '';
  for (const ch of s) {
    if ('#$%&_{}'.includes(ch)) out += `\\${ch}`;
    else if (ch === '\\') out += '\\textbackslash{}';
    else if (ch === '~') out += '\\textasciitilde{}';
    else if (ch === '^') out += '\\textasciicircum{}';
    else if (TEX_OF.has(ch)) out += ch === '−' ? '-' : `$${TEX_OF.get(ch)}$`;
    else out += ch;
  }
  // Accented characters: x + combining mark → $\hat{x}$
  return out.replace(/(.)([̂̄̅̇̈̃⃗])/gu, (_m, c: string, mark: string) => `$\\${ACCENT_TEX[mark]}{${c}}$`);
}

/** Label markup (v_{out}, \omega, ^\circ) → LaTeX text-mode source. */
export function texLabel(src: string): string {
  return parseMath(src)
    .map((r) => {
      const t = escapeText(r.text);
      return r.shift === 'sub' ? `\\textsubscript{${t}}` : r.shift === 'sup' ? `\\textsuperscript{${t}}` : t;
    })
    .join('')
    .replace(/\$\$/g, ''); // join adjacent math runs
}

const num = (v: number) => (Number.isFinite(v) ? String(Number(v.toPrecision(7))) : 'nan');
const PX_TO_CM = 2.54 / 96;

/** Pixels (96 dpi) → TeX points. */
const PX_TO_PT = 0.75;
const tikzDash = (d: string | undefined) => (d === 'dashed' ? 'dashed' : d === 'dotted' ? 'dotted' : d === 'dashdot' ? 'dashdotted' : 'solid');

/**
 * Drawing commands for scene items (timing lanes share their geometry with the screen this way).
 * `at` writes a pixel position as a TikZ coordinate, `colour` returns the name of a defined colour.
 * Clipping is left to the axis the commands are placed in.
 */
export function itemsToTikz(items: readonly SceneItem[], at: (x: number, y: number) => string, colour: (hex: string) => string): string[] {
  const out: string[] = [];
  const pt = (px: number) => `${(px * PX_TO_PT).toFixed(2)}pt`;
  const paint = (c: string | undefined): c is string => !!c && c !== 'none';
  const chain = (p: readonly number[]) => {
    const xy: string[] = [];
    for (let i = 0; i + 1 < p.length; i += 2) xy.push(at(p[i]!, p[i + 1]!));
    return xy.join(' -- ');
  };
  for (const it of items) {
    const opacity = it.type !== 'text' && it.opacity !== undefined ? [`opacity=${it.opacity}`] : [];
    switch (it.type) {
      case 'poly': {
        const o = [...(paint(it.fill) ? [`fill=${colour(it.fill)}`] : []), ...(paint(it.stroke) ? [`draw=${colour(it.stroke)}`, `line width=${pt(it.width ?? 1)}`, 'line join=round'] : [])];
        if (o.length && it.points.length >= 6) out.push(`\\path[${[...o, ...opacity].join(', ')}] ${chain(it.points)} -- cycle;`);
        break;
      }
      case 'path':
        for (const pl of it.polylines) {
          if (pl.length >= 4) out.push(`\\draw[${[colour(it.stroke), `line width=${pt(it.width)}`, 'line join=round', tikzDash(it.dash), ...opacity].join(', ')}] ${chain(pl)};`);
        }
        break;
      case 'line':
        out.push(`\\draw[${[colour(it.stroke), `line width=${pt(it.width)}`, tikzDash(it.dash), ...opacity].join(', ')}] ${chain([it.x1, it.y1, it.x2, it.y2])};`);
        break;
      case 'rect': {
        const o = [...(paint(it.fill) ? [`fill=${colour(it.fill)}`] : []), ...(paint(it.stroke) ? [`draw=${colour(it.stroke)}`, `line width=${pt(it.strokeWidth ?? 1)}`] : [])];
        if (o.length) out.push(`\\path[${[...o, ...opacity].join(', ')}] ${at(it.x, it.y)} rectangle ${at(it.x + it.w, it.y + it.h)};`);
        break;
      }
      case 'text': {
        // TikZ anchors name the point of the text box that sits on the coordinate.
        const v = it.baseline === 'top' ? 'north' : it.baseline === 'bottom' ? 'south' : '';
        const h = it.anchor === 'start' ? 'west' : it.anchor === 'end' ? 'east' : '';
        const size = it.size * PX_TO_PT;
        const o = [`anchor=${[v, h].filter(Boolean).join(' ') || 'center'}`, 'inner sep=0pt', `text=${colour(it.fill)}`, `font=\\fontsize{${size.toFixed(1)}}{${(size * 1.2).toFixed(1)}}\\selectfont`];
        if (it.rotate) o.push(`rotate=${-it.rotate}`);
        out.push(`\\node[${o.join(', ')}] at ${at(it.x, it.y)} {${texLabel(it.text)}};`);
        break;
      }
    }
  }
  return out;
}

export function figureToTikz(input: FigureInput, o: TikzOptions): string {
  const layout = computeLayout(input);
  const th = input.theme;
  const [t0, t1] = layout.xRange;
  const [tf] = prefixFactorFor(Math.max(Math.abs(t0), Math.abs(t1)), 1);
  const xt = timeTicks(layout, input.axes?.x);
  const xs = input.axes?.x;
  const xTitle = xs?.title?.trim() ? xs.title : `${input.xTitle} (${xt.unitLabel})`;

  // Colours.
  const colours = new Map<string, string>();
  const colour = (hex: string) => {
    const h = hex.replace('#', '').toUpperCase();
    if (!colours.has(h)) colours.set(h, `wl${colours.size}`);
    return colours.get(h)!;
  };

  const n = Math.max(1, layout.panels.length);
  const widthCm = input.width * PX_TO_CM;
  const heightCm = Math.max(2, (input.height * PX_TO_CM) / n);
  const anns = resolveAnnotations(input.annotations, layout, (id) => input.panels.flatMap((p) => p.traces).find((t) => t.id === id)?.unit);

  // With timing lanes every panel has its own height, so the sizes are those of the screen layout.
  // Then things outside the axes can be placed from there too (`outside`).
  const hasLanes = layout.panels.some((p) => p.lane) || !!input.cycles || anns.some((r) => r.panel1 || r.a.shape);
  const origin = layout.panels[0]!;
  const outside = (x: number, y: number) => `([xshift=${cm(x - origin.x)}, yshift=${cm(origin.y - y)}]group c1r1.north west)`;
  const cycleX = cycleLines(input.cycles, layout);
  const cm = (px: number) => `${(px * PX_TO_CM).toFixed(3)}cm`;
  const gapAbove = (i: number) => (i === 0 ? 0 : layout.panels[i]!.y - layout.panels[i - 1]!.y - layout.panels[i - 1]!.h);
  const minGap = Math.min(...layout.panels.slice(1).map((_, i) => gapAbove(i + 1)), 14);

  const body: string[] = [];
  body.push(
    `\\begin{groupplot}[group style={group size=1 by ${n}, vertical sep=${hasLanes ? cm(minGap) : '0.35cm'}, x descriptions at=edge bottom},`,
    hasLanes ? `  width=${cm(layout.plotW)}, scale only axis,` : `  width=${widthCm.toFixed(2)}cm, height=${heightCm.toFixed(2)}cm, scale only axis=false,`,
    `  xmin=${num(t0 / tf)}, xmax=${num(t1 / tf)}, xlabel={${texLabel(xTitle)}},`,
    `  grid=major, major grid style={line width=0.2pt, draw=gray!35}, tick label style={font=\\small}, label style={font=\\small},`,
    ...(layout.cycles?.foot ? [`  xticklabel style={yshift=-${cm(layout.cycles.foot)}},`] : []),
    `  scaled ticks=false, legend style={font=\\footnotesize, draw=gray!60}, legend cell align=left]`,
  );

  layout.panels.forEach((pl, idx) => {
    const pin = input.panels[idx];
    const traces = pin?.traces ?? [];
    const units = new Set(traces.map((t) => t.unit));
    const unit = units.size === 1 ? [...units][0]! : '';
    const ys = input.axes?.y?.[pl.id];
    const [lo, hi] = pl.yRange;
    const size = hasLanes ? [`height=${cm(pl.h)}`, ...(gapAbove(idx) - minGap > 0.01 ? [`yshift=-${cm(gapAbove(idx) - minGap)}`] : [])] : [];
    if (pl.lane) {
      // The lane's own drawing in axis coordinates: time, and the height of the panel from 0 to 1.
      const at = (x: number, y: number) => `(axis cs:${num((t0 + ((x - layout.plotX) / layout.plotW) * (t1 - t0)) / tf)},${num((pl.y + pl.h - y) / pl.h)})`;
      const name = laneName(pin?.title ?? '', pl, layout, th.fontSize);
      const row = num((pl.y + pl.h - (pl.lane.top + pl.lane.bottom) / 2) / pl.h);
      body.push(
        `\\nextgroupplot[${[...size, 'ymin=0', 'ymax=1', 'ytick=\\empty', 'axis line style={draw=none}', 'tick style={draw=none}', ...(cycleX.length ? ['xmajorgrids=false'] : []), `every axis y label/.style={at={(axis description cs:0,${row})}, anchor=east, xshift=-5pt, inner sep=0pt, font=\\small}`, `ylabel={${texLabel(name?.text ?? '')}}`].join(', ')}]`,
        ...itemsToTikz(cycleX.map((x) => cycleLine(x, pl.y, pl.y + pl.h, th)), at, colour),
        ...itemsToTikz(laneScene(traces[0]!, pl, layout, th), at, colour),
        ...(idx === n - 1 ? itemsToTikz([{ type: 'line', x1: pl.x, y1: pl.y + pl.h, x2: pl.x + pl.w, y2: pl.y + pl.h, stroke: th.axisColor, width: 1 }], at, colour) : []),
      );
      drawAnnotationsOf(pl, (v) => (v - lo) / (hi - lo), at);
      return;
    }
    const yt = pl.log ? null : niceTicks(lo, hi, 5, unit, 1e12, { step: ys?.tickStep, decimals: ys?.decimals });
    const [yf] = pl.log ? [1] : prefixFactorFor(Math.max(Math.abs(lo), Math.abs(hi)), 1e12);
    const base = pin?.title ?? (traces.length === 1 ? traces[0]!.name : '');
    const unitLabel = yt?.unitLabel ?? unit;
    const yTitle = ys?.title?.trim() ? ys.title : unitLabel ? (base ? `${base} (${unitLabel})` : unitLabel) : base;
    const opts = [...size, `ymin=${num(lo / yf)}`, `ymax=${num(hi / yf)}`, `ylabel={${texLabel(yTitle)}}`];
    if (pl.log) opts.push('ymode=log');
    const legend = input.showLegend && th.legend !== 'none' && traces.filter((t) => t.showInLegend !== false).length > 1;
    if (legend) opts.push(`legend pos=${th.legend === 'top-left' ? 'north west' : th.legend === 'bottom-left' ? 'south west' : th.legend === 'bottom-right' ? 'south east' : th.legend === 'outside-right' ? 'outer north east' : 'north east'}`);
    const pt = ys?.panelTitle?.trim();
    if (pt) opts.push(`title={${texLabel(pt)}}`);
    body.push(`\\nextgroupplot[${opts.join(', ')}]`);
    for (const x of cycleX) {
      const at = num((t0 + ((x - layout.plotX) / layout.plotW) * (t1 - t0)) / tf);
      body.push(`\\draw[${colour(th.gridMajor)}, line width=0.75pt, dotted] ({axis cs:${at},${num(hi / yf)}}|-{rel axis cs:0,0}) -- ({axis cs:${at},${num(hi / yf)}}|-{rel axis cs:0,1});`);
    }
    for (const tr of traces) {
      const s = sampleSignal(tr.signal, t0, t1, Math.max(50, o.samples));
      const style = `${colour(tr.color)}, line width=${(tr.lineWidth * th.lineScale * 0.75).toFixed(2)}pt, ${tikzDash(s.mode === 'envelope' ? 'solid' : tr.dash)}`;
      s.lines.forEach((line, k) => {
        const pts: string[] = [];
        for (let i = 0; i < line.t.length; i++) {
          const v = line.y[i]!;
          if (pl.log && !(v > 0)) continue;
          pts.push(`(${num(line.t[i]! / tf)},${num(v / yf)})`);
        }
        if (!pts.length) return;
        const forget = k > 0 || !legend || tr.showInLegend === false ? ', forget plot' : '';
        body.push(`\\addplot[${style}${forget}] coordinates {`);
        for (let i = 0; i < pts.length; i += 8) body.push(`  ${pts.slice(i, i + 8).join(' ')}`);
        body.push('};');
        if (k === 0 && legend && tr.showInLegend !== false) body.push(`\\addlegendentry{${texLabel(tr.name)}}`);
      });
      if (tr.signal.impulses) body.push(`% ${texLabel(tr.name).replace(/\n/g, ' ')}: ideal impulses (δ) are not exported to TikZ.`);
    }
    drawAnnotationsOf(pl, (v) => v / yf);
  });

  /** Drawn after the axes, because it may join two of them. */
  function connectorsLater(r: (typeof anns)[number]) {
    return r.a.kind === 'arrow' && !!(r.panel1 || r.a.shape);
  }

  /** Annotations of a panel, in axis coordinates (`ay` = data value → axis value). */
  function drawAnnotationsOf(pl: { id: string }, ay: (v: number) => number, at?: (x: number, y: number) => string) {
    for (const r of anns.filter((x) => x.panel.id === pl.id)) {
      const a = r.a;
      if (connectorsLater(r)) continue;
      if (a.kind === 'gap') {
        body.push(...itemsToTikz(gapItems(r, layout, th.plotBackground, 1.1 * th.lineScale * (a.width ?? 1)), at!, colour));
        continue;
      }
      const c = colour(a.color);
      const lw = (base: number) => (base * (a.width ?? 1)).toFixed(2);
      const sz = a.size ?? 1;
      const fontCmd = sz < 0.85 ? '\\footnotesize' : sz <= 1.15 ? '\\small' : sz <= 1.5 ? '\\normalsize' : '\\large';
      const P = (t: number, v: number) => `(axis cs:${num(t / tf)},${num(ay(v))})`;
      if (a.kind === 'text') body.push(`\\node[anchor=west, text=${c}, font=${fontCmd}] at ${P(a.t0, a.y0)} {${texLabel(a.text)}};`);
      else if (a.kind === 'arrow') {
        body.push(`\\draw[${c}, -{Stealth[length=5pt]}, line width=${lw(0.6)}pt] ${P(a.t0, a.y0)} -- ${P(a.t1, a.y1)};`);
        if (a.text) body.push(`\\node[anchor=${a.t1 > a.t0 ? 'east' : 'west'}, text=${c}, font=\\small] at ${P(a.t0, a.y0)} {${texLabel(annotationText(a))}};`);
      } else if (a.kind === 'dim-t') {
        // Left out where it does not fit, like on screen.
        const label = dimensionText(r, layout, th.fontSize);
        body.push(`\\draw[${c}, {Bar[]Stealth[length=4pt]}-{Stealth[length=4pt]Bar[]}, line width=${lw(0.5)}pt] ${P(a.t0, a.y0)} -- ${label ? `node[above, font=\\footnotesize] {${texLabel(label)}} ` : ''}${P(a.t1, a.y0)};`);
      } else {
        body.push(`\\draw[${c}, {Bar[]Stealth[length=4pt]}-{Stealth[length=4pt]Bar[]}, line width=${lw(0.5)}pt] ${P(a.t0, a.y0)} -- node[right, font=\\footnotesize] {${texLabel(dimensionLabel(a, r.unit))}} ${P(a.t0, a.y1)};`);
      }
    }
  }
  body.push('\\end{groupplot}');
  // The cycle lines run on between the lanes.
  layout.panels.forEach((pl, i) => {
    const gap = cycleGap(layout, i);
    if (gap > 0) body.push(...itemsToTikz(cycleX.map((x) => cycleLine(x, pl.y - gap, pl.y, th)), outside, colour));
  });
  // Connectors, which may join two axes, cut at the outline of the plots like on screen.
  const connectors = anns.filter(connectorsLater);
  if (connectors.length) {
    const last = layout.panels[n - 1]!;
    const items = connectors.flatMap((r) => connectorItems(r.a.shape ? r : { ...r, a: { ...r.a, shape: '-' } }, layout, th.fontSize, 1.3 * th.lineScale, th.plotBackground));
    body.push('\\begin{scope}', `\\clip ${outside(layout.plotX, origin.y)} rectangle ${outside(layout.plotX + layout.plotW, last.y + last.h)};`, ...itemsToTikz(items, outside, colour), '\\end{scope}');
  }
  body.push(...itemsToTikz(cycleLabelItems(input.cycles, layout, th), outside, colour));
  for (const b of laneBrackets(input.panels, layout)) {
    // Beside the lane names, which end 5 pt left of the axes.
    const dx = cm(layout.plotX - layout.bracketW);
    body.push(
      `\\draw[${colour(th.mutedText)}, line width=0.75pt] ([xshift=-${dx}+3pt]group c1r${b.first + 1}.north west) -- ++(-3pt,0) |- node[pos=0.25, rotate=90, anchor=south, font=\\small, text=${colour(th.text)}] {${texLabel(b.name)}} ([xshift=-${dx}+3pt]group c1r${b.last + 1}.south west);`,
    );
  }
  const ft = input.title?.text.trim();
  if (ft) {
    const t = input.title!;
    const size = t.size ?? th.fontSize * 1.4;
    const cmd = size < 11 ? '\\small' : size < 15 ? '\\large' : size < 20 ? '\\Large' : '\\LARGE';
    const fam = t.font === 'serif' ? '\\rmfamily' : t.font === 'mono' ? '\\ttfamily' : '\\sffamily';
    const style = `${cmd}${fam}${t.bold ? '\\bfseries' : ''}${t.italic ? '\\itshape' : ''}`;
    const above = layout.cycles ? `, yshift=${cm(origin.y - layout.cycles.headTop)}` : '';
    body.push(`\\node[above=4pt, anchor=south${t.align === 'left' ? ' west' : ''}${above}, font=${style}] at (group c1r1.north${t.align === 'left' ? ' west' : ''}) {${texLabel(ft)}};`);
  }

  const defs = [...colours].map(([hex, name]) => `\\definecolor{${name}}{HTML}{${hex}}`);
  const pic = ['\\begin{tikzpicture}', ...defs, ...body, '\\end{tikzpicture}'];
  const header = `% Generated by WaveLab. Requires pgfplots (groupplots library) and the TikZ arrows.meta library.`;
  if (!o.standalone) {
    return [header, '% In the preamble: \\usepackage{pgfplots} \\usepgfplotslibrary{groupplots} \\usetikzlibrary{arrows.meta} \\pgfplotsset{compat=1.17}', ...pic, ''].join('\n');
  }
  return [
    header,
    '\\documentclass[tikz,border=4pt]{standalone}',
    '\\usepackage{pgfplots}',
    '\\usepgfplotslibrary{groupplots}',
    '\\usetikzlibrary{arrows.meta}',
    '\\pgfplotsset{compat=1.17}',
    '\\begin{document}',
    ...pic,
    '\\end{document}',
    '',
  ].join('\n');
}
