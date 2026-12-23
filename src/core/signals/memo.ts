/**
 * Remembers the last two values of a function of time.
 *
 * A converter voltage refers to the same gates, references and currents many times at one instant, and
 * at that instant minus the dead time. Without this, every reference evaluated the whole tree below it
 * again. Two entries cover that pattern; the results are exactly those of `f`.
 */
export function lastTwo(f: (t: number) => number): (t: number) => number {
  let t1 = NaN; // NaN equals nothing: empty
  let v1 = NaN;
  let t2 = NaN;
  let v2 = NaN;
  return (t) => {
    if (t === t1) return v1;
    if (t === t2) return v2;
    const v = f(t);
    t2 = t1;
    v2 = v1;
    t1 = t;
    v1 = v;
    return v;
  };
}
