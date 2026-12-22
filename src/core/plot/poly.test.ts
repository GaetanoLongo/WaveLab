import { describe, expect, it } from 'vitest';
import { itemsToTikz } from '../export/tikz';
import { hatchConvex } from './hatch';
import { composeScenes, type Scene, type ScenePoly } from './scene';
import { sceneToSvg } from './svg';

/** Hexagon of a bus cell: pointed ends, flat top and bottom. */
const HEX = [10, 20, 14, 10, 96, 10, 100, 20, 96, 30, 14, 30];

/** Signed distance test: inside (or on) every edge of a convex polygon. */
function inside(poly: number[], x: number, y: number, tol = 1e-9): boolean {
  const n = poly.length / 2;
  let sign = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = poly[2 * j]! - poly[2 * i]!;
    const ey = poly[2 * j + 1]! - poly[2 * i + 1]!;
    const c = (ex * (y - poly[2 * i + 1]!) - ey * (x - poly[2 * i]!)) / Math.hypot(ex, ey);
    if (Math.abs(c) <= tol) continue;
    if (sign === 0) sign = Math.sign(c);
    else if (Math.sign(c) !== sign) return false;
  }
  return true;
}

describe('analytic hatching', () => {
  it('keeps every segment inside the hexagon, with both ends on its outline', () => {
    const segs = hatchConvex(HEX, 5);
    expect(segs.length).toBeGreaterThan(10);
    for (const [x0, y0, x1, y1] of segs as Array<[number, number, number, number]>) {
      for (const f of [0, 0.25, 0.5, 0.75, 1]) expect(inside(HEX, x0 + f * (x1 - x0), y0 + f * (y1 - y0))).toBe(true);
      // Extending the segment by 0.1 px leaves the polygon at both ends.
      expect(inside(HEX, x0 - 0.1, y0 + 0.1)).toBe(false);
      expect(inside(HEX, x1 + 0.1, y1 - 0.1)).toBe(false);
      expect(x0 + y0).toBeCloseTo(x1 + y1, 9); // 45°
    }
  });

  it('spaces the lines evenly and lines them up across neighbouring cells', () => {
    const step = 5 * Math.SQRT2;
    const all = [...hatchConvex(HEX, 5), ...hatchConvex(HEX.map((v, i) => (i % 2 ? v : v + 90)), 5)];
    for (const s of all) expect((s[0]! + s[1]!) / step).toBeCloseTo(Math.round((s[0]! + s[1]!) / step), 9);
  });

  it('covers the polygon: no point is farther than the spacing from a line', () => {
    const segs = hatchConvex(HEX, 5);
    const cs = segs.map((s) => s[0]! + s[1]!);
    for (let x = 16; x < 95; x += 1.7) expect(Math.min(...cs.map((c) => Math.abs(c - (x + 20)) / Math.SQRT2))).toBeLessThanOrEqual(2.5 + 1e-9);
  });

  it('works for either winding, and returns nothing for degenerate input', () => {
    const rev: number[] = [];
    for (let i = HEX.length - 2; i >= 0; i -= 2) rev.push(HEX[i]!, HEX[i + 1]!);
    expect(hatchConvex(rev, 5).length).toBe(hatchConvex(HEX, 5).length);
    expect(hatchConvex([0, 0, 10, 10])).toEqual([]);
    expect(hatchConvex([0, 0, 10, 0, 10, NaN])).toEqual([]);
    expect(hatchConvex(HEX, 0)).toEqual([]);
  });
});

const poly: ScenePoly = { type: 'poly', points: HEX, fill: '#fff7b0', stroke: '#1c2330', width: 1.5, clipId: 'c', dataId: 'a"b' };
const scene = (items: Scene['items']): Scene => ({
  width: 120, height: 40, background: null, fontFamily: 'Inter', clips: [{ id: 'c', x: 0, y: 0, w: 120, h: 40 }], items,
});

describe('poly scene item', () => {
  it('is written to SVG as a polygon with fill, outline, clip and escaped id', () => {
    const svg = sceneToSvg(scene([poly]), 'p-');
    expect(svg).toContain('<polygon points="10,20 14,10 96,10 100,20 96,30 14,30" fill="#fff7b0" stroke="#1c2330" stroke-width="1.5"');
    expect(svg).toContain('clip-path="url(#p-c)"');
    expect(svg).toContain('data-signal="a&quot;b"');
    expect(sceneToSvg(scene([{ type: 'poly', points: HEX }]))).toContain('fill="none"/>');
  });

  it('is moved and its clip renamed when scenes are composed, without touching the original', () => {
    const s = composeScenes([{ scene: scene([poly]), x: 0, y: 0 }, { scene: scene([poly]), x: 100, y: 50 }], 300, 100, null);
    const moved = s.items[1] as ScenePoly;
    expect(moved.points.slice(0, 4)).toEqual([110, 70, 114, 60]);
    expect(moved.clipId).toBe('c1-c');
    expect(s.clips.map((c) => c.id)).toContain('c1-c');
    expect(poly.points[0]).toBe(10);
  });

  it('is written to TikZ, with its hatching as plain lines', () => {
    const tex = itemsToTikz(
      [poly, { type: 'path', polylines: [[1, 2, 3, 4]], stroke: '#888888', width: 1, dash: 'solid' }, { type: 'text', x: 5, y: 6, text: '0x1F_{h}', size: 12, fill: '#000000', anchor: 'middle', baseline: 'middle' }],
      (x, y) => `(${x},${y})`,
      (hex) => `C${hex.slice(1)}`,
    );
    expect(tex[0]).toBe('\\path[fill=Cfff7b0, draw=C1c2330, line width=1.13pt, line join=round] (10,20) -- (14,10) -- (96,10) -- (100,20) -- (96,30) -- (14,30) -- cycle;');
    expect(tex[1]).toBe('\\draw[C888888, line width=0.75pt, line join=round, solid] (1,2) -- (3,4);');
    expect(tex[2]).toContain('anchor=center');
    expect(tex[2]).toContain('{0x1F\\textsubscript{h}}');
    expect(itemsToTikz([{ type: 'poly', points: HEX }], () => '', () => '')).toEqual([]);
  });
});
