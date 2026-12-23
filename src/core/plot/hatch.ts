/**
 * Diagonal hatching computed analytically: line segments clipped to a convex polygon, instead of an
 * SVG <pattern>, so every export (PDF, TikZ) draws the same plain lines.
 */

/** Perpendicular distance (px) between hatch lines. */
export const HATCH_SPACING = 5;

/**
 * 45° segments ("/" on screen) inside a convex polygon given as flat [x0, y0, x1, y1, ...] pixels.
 * The lines sit on x + y = k·spacing·√2 whatever the polygon, so neighbouring cells line up.
 */
export function hatchConvex(points: readonly number[], spacing = HATCH_SPACING): number[][] {
  const n = points.length / 2;
  if (n < 3 || !(spacing > 0)) return [];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const c = points[2 * i]! + points[2 * i + 1]!;
    lo = Math.min(lo, c);
    hi = Math.max(hi, c);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  const step = spacing * Math.SQRT2;
  const out: number[][] = [];
  for (let k = Math.ceil(lo / step); k * step <= hi; k++) {
    const c = k * step;
    // Crossings of x + y = c with the outline; a convex polygon gives one interval.
    let x0 = Infinity;
    let x1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = points[2 * i]!;
      const bx = points[2 * j]!;
      const ca = ax + points[2 * i + 1]! - c;
      const cb = bx + points[2 * j + 1]! - c;
      if ((ca > 0 && cb > 0) || (ca < 0 && cb < 0)) continue;
      const xs = ca === cb ? [ax, bx] : [ax + ((bx - ax) * ca) / (ca - cb)];
      for (const x of xs) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
      }
    }
    if (x1 - x0 > 0.05) out.push([x0, c - x0, x1, c - x1]);
  }
  return out;
}
