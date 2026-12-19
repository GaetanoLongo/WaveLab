import { describe, expect, it } from 'vitest';
import { defaultGenerator } from '../model/defaults';
import { compileGenerator } from '../signals/generator';
import { figureToTikz } from '../export/tikz';
import { buildFigure, LIGHT_TECHNICAL, panelsForMode, type FigureInput, type TraceInput } from './layout';
import type { SceneText } from './scene';
import { sceneToSvg } from './svg';

const tr = (id: string): TraceInput => ({
  id,
  name: id,
  signal: compileGenerator(defaultGenerator('sine')),
  color: '#000',
  lineWidth: 1.5,
  dash: 'solid',
  unit: 'V',
});

const base = (extra: Partial<FigureInput> = {}): FigureInput => ({
  width: 800,
  height: 500,
  panels: panelsForMode('stacked', [tr('a'), tr('b')], {}),
  xRange: [0, 0.04],
  xTitle: 'Time',
  showLegend: true,
  theme: LIGHT_TECHNICAL,
  ...extra,
});

const texts = (i: FigureInput) => buildFigure(i).scene.items.filter((x): x is SceneText => x.type === 'text');

describe('figure and plot titles', () => {
  it('changes nothing when no title is set', () => {
    const a = buildFigure(base());
    const b = buildFigure(base({ axes: { y: { 'stack-a': {} } } }));
    expect(b.layout.panels.map((p) => [p.y, p.h])).toEqual(a.layout.panels.map((p) => [p.y, p.h]));
  });

  it('a figure title pushes the plots down and is drawn with its own font and size', () => {
    const a = buildFigure(base()).layout;
    const withTitle = base({ title: { text: 'V_{out} ripple', font: 'serif', size: 24, bold: true, italic: true } });
    const l = buildFigure(withTitle).layout;
    expect(l.panels[0]!.y).toBeGreaterThan(a.panels[0]!.y + 20);
    const t = texts(withTitle).find((x) => x.text === 'V_{out} ripple')!;
    expect(t.size).toBe(24);
    expect(t.family).toMatch(/Times/);
    expect(t.weight).toBe('bold');
    expect(t.y + t.size / 2).toBeLessThan(l.panels[0]!.y); // above the first plot
    const svg = sceneToSvg(buildFigure(withTitle).scene);
    expect(svg).toContain('font-style="italic"');
  });

  it('a plot title sits between the panels without overlapping the panel above', () => {
    const i = base({ axes: { y: { 'stack-b': { panelTitle: 'Second' } } } });
    const l = buildFigure(i).layout;
    const [p1, p2] = l.panels;
    const t = texts(i).find((x) => x.text === 'Second')!;
    expect(t.y - t.size / 2).toBeGreaterThanOrEqual(p1!.y + p1!.h);
    expect(t.y + t.size / 2).toBeLessThanOrEqual(p2!.y);
  });

  it('a horizontal y title is not rotated and stays above the panel at its left edge', () => {
    const i = base({ axes: { y: { 'stack-a': { yTitleHorizontal: true, title: 'I_{L} (A)' }, 'stack-b': { yTitleHorizontal: true, panelTitle: 'P' } } } });
    const l = buildFigure(i).layout;
    const t = texts(i).find((x) => x.text === 'I_{L} (A)')!;
    expect(t.rotate).toBeUndefined();
    expect(t.anchor).toBe('start');
    expect(t.x).toBe(l.panels[0]!.x);
    expect(t.y).toBeLessThan(l.panels[0]!.y);
    // With both a plot title and a horizontal axis title they take separate lines.
    const pt = texts(i).find((x) => x.text === 'P')!;
    const yt = texts(i).filter((x) => x.anchor === 'start' && x.y < l.panels[1]!.y && x.y > l.panels[0]!.y + l.panels[0]!.h);
    expect(pt.y).toBeLessThan(yt[0]!.y);
  });

  it('exports the titles to TikZ', () => {
    const tex = figureToTikz(base({ title: { text: 'Main', font: 'mono' }, axes: { y: { 'stack-a': { panelTitle: 'First' } } } }), { standalone: false, samples: 50 });
    expect(tex).toContain('title={First}');
    expect(tex).toContain('{Main}');
    expect(tex).toContain('\\ttfamily');
  });
});
