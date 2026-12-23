import { describe, expect, it } from 'vitest';
import type { TimingSegment } from '../model/signal-defs';
import { carryOver, formatWave, joinData, parseWave, rescale, splitData, type ParsedWave } from './wavejson';

const US = { period: 1e-6, origin: 0 };
const parse = (wave: string, labels: string[] = [], grid = US): ParsedWave => {
  const w = parseWave(wave, labels, grid);
  if (typeof w === 'string') throw new Error(w);
  return w;
};
const brief = (w: ParsedWave) => w.segments.map((s) => `${s.state}@${Number((s.t * 1e6).toPrecision(9))}`).join(' ');

describe('wave shorthand → segments', () => {
  it('reads levels, X, Z, cells with texts and colours', () => {
    const w = parse('01.x=3.z', ['D_{0}', 'D_{1}']);
    expect(brief(w)).toBe('0@0 1@1 x@3 bus@4 bus@5 z@7');
    expect(w.end).toBe(8e-6);
    expect(w.segments[3]).toEqual({ t: 4e-6, state: 'bus', label: 'D_{0}' });
    expect(w.segments[4]).toEqual({ t: 5e-6, state: 'bus', label: 'D_{1}', fill: '3' });
  });

  it('expands clocks into half cycles, going on over "."', () => {
    expect(brief(parse('p.0'))).toBe('1@0 0@0.5 1@1 0@1.5');
    expect(brief(parse('n.'))).toBe('0@0 1@0.5 0@1 1@1.5');
    expect(brief(parse('1p'))).toBe('1@0 0@1.5');
  });

  it('reads h l H L u d as levels and takes arrows from P N H L', () => {
    expect(brief(parse('hlHLud'))).toBe('1@0 0@1 1@2 0@3 1@4 0@5');
    const arrows = (w: string) => parse(w).segments.filter((s) => s.arrow).map((s) => `${s.state}@${Number((s.t * 1e6).toPrecision(9))}`).join(' ');
    expect(arrows('hlud')).toBe('');
    expect([arrows('P.p'), arrows('N.'), arrows('lHlh'), arrows('hL')]).toEqual(['1@0 1@1', '0@0 0@1', '1@1', '0@1']);
  });

  it('joins equal levels but keeps equal cells apart; "|" extends and is reported', () => {
    expect(brief(parse('00xx=='))).toBe('0@0 x@2 bus@4 bus@5');
    expect(parse('1|.0')).toMatchObject({ gaps: [1], end: 4e-6 });
  });

  it('has exact cycle times and honours the origin', () => {
    expect(parse('01.0').segments.map((s) => s.t)).toEqual([0, 1e-6, 3e-6]);
    expect(parse('01', [], { period: 0.5, origin: -1 }).segments.map((s) => s.t)).toEqual([-1, -0.5]);
  });

  it('refuses what it cannot read, with the reason', () => {
    for (const [wave, msg] of [['', /empty/], ['.1', /cannot start/], ['|', /cannot start/], ['01q', /“q” \(character 3\)/], ['0'.repeat(10_001), /longer/]] as const) {
      expect(parseWave(wave, [], US)).toMatch(msg);
    }
    expect(parseWave('01', [], { period: 0, origin: 0 })).toMatch(/period/);
    expect(parseWave('01', [], { period: 1e6, origin: 0 })).toMatch(/beyond/);
    expect(parseWave('01', [], { period: 1e-15, origin: 1e5 })).toMatch(/too short/);
    expect(parseWave('=', ['x'.repeat(201)], US)).toMatch(/longer than 200/);
  });
});

describe('segments → wave shorthand', () => {
  it('writes the simplest wave, with P / N for clocks with arrows', () => {
    const back = (w: string, arrows?: 'rise' | 'fall') => formatWave(parse(w), US, arrows)?.wave;
    expect(back('0011xz..')).toBe('0.1.xz..');
    expect(back('pppp0011')).toBe('p...0.1.');
    expect(back('1p.n.10')).toBe('1p.n.10');
    expect(back('P..', 'rise')).toBe('P..');
    expect(back('p..', 'fall')).toBe('p..');
    expect(back('N0', 'fall')).toBe('NL');
    expect(back('=2.9')).toBe('==.9');
    // The lane's own setting is written the same way as the arrows of single edges.
    expect(back('p.0h', 'rise')).toBe('P.0H');
    expect(back('lHl.h1L')).toBe('0H0.1.L');
    expect(back('Pp.P')).toBe('Pp.P');
    // No edge where a level runs into a clock: its case follows the next cycle.
    expect([back('0n'), back('1P.'), back('0N.0'), back('1p.0')]).toEqual(['0n', '1P.', '0N.0', '1p.0']);
    expect(formatWave(parse('p.1..0'), US, undefined, [1, 4, 5])?.wave).toBe('p|1.|0');
  });

  it('gives up off the grid', () => {
    const seg = (...t: number[]): TimingSegment[] => t.map((x, i) => ({ t: x * 1e-6, state: i % 2 ? '1' : '0' }));
    expect(formatWave({ segments: seg(0, 1.2), end: 3e-6 }, US)).toBeNull();
    expect(formatWave({ segments: seg(0, 1), end: 2.5e-6 }, US)).toBeNull();
    expect(formatWave({ segments: seg(1, 2), end: 3e-6 }, US)).toBeNull();
    expect(formatWave({ segments: [{ t: 0, state: 'x' }, { t: 0.5e-6, state: '1' }], end: 1e-6 }, US)).toBeNull();
    // The rounding residue of a drag is not off the grid.
    expect(formatWave({ segments: seg(0, 1 + 1e-9), end: 2e-6 }, US)?.wave).toBe('01');
  });

  it('reads and rewrites every wave of the design fixtures', () => {
    const files = import.meta.glob('/docs/design/timing/wavejson/*.json', { eager: true, import: 'default' });
    let n = 0;
    const visit = (x: unknown): void => {
      if (Array.isArray(x)) return x.forEach(visit);
      if (typeof x !== 'object' || x === null || !('wave' in x)) return;
      const lane = x as { wave: string; data?: string[] };
      const w = parse(lane.wave, lane.data ?? []);
      const f = formatWave(w, US, undefined, w.gaps)!;
      expect(parse(f.wave, f.labels).segments).toEqual(w.segments);
      n++;
    };
    for (const f of Object.values(files)) visit((f as { signal: unknown }).signal);
    expect(n).toBeGreaterThan(20);
  });
});

describe('cell texts', () => {
  it('splits at commas, else at spaces, or reads a JSON list', () => {
    expect(splitData(' a  b ')).toEqual(['a', 'b']);
    expect(splitData('read data, , x')).toEqual(['read data', '', 'x']);
    expect(splitData('["a, b", 3]')).toEqual(['a, b', '3']);
    expect(splitData('[7:0] [3:0]')).toEqual(['[7:0]', '[3:0]']);
    expect(splitData('')).toEqual([]);
  });

  it('writes a line that reads back the same', () => {
    for (const l of [[], ['a'], ['a', 'b'], ['a b', 'c'], ['a b'], ['a,b', 'c'], ['', 'x'], ['[7:0]'], ['["q"]'], ['V_{a,b}']]) expect(splitData(joinData(l))).toEqual(l);
    expect(joinData(['a', '', ''])).toBe('a');
  });
});

describe('rewriting a lane', () => {
  it('keeps values and own colours by cell, uncertainty by transition', () => {
    const old: TimingSegment[] = [{ t: 0, state: '0' }, { t: 1e-6, state: 'bus', value: 5, fill: '#112233', early: 1e-9 }, { t: 2e-6, state: '1', late: 2e-9 }];
    const next = carryOver(old, parse('0.=1').segments, 1e-6);
    expect(next).toEqual([{ t: 0, state: '0' }, { t: 2e-6, state: 'bus', value: 5, fill: '#112233' }, { t: 3e-6, state: '1' }]);
    expect(carryOver(old, parse('031').segments, 1e-6)).toEqual([{ t: 0, state: '0' }, { t: 1e-6, state: 'bus', value: 5, fill: '3', early: 1e-9 }, { t: 2e-6, state: '1', late: 2e-9 }]);
  });

  it('stretches with the cycle period', () => {
    const w = parse('0p.1');
    const p = { ...w, low: 0, high: 1, transition: 0 };
    expect(formatWave(rescale(p, US, 3e-7), { period: 3e-7, origin: 0 })?.wave).toBe(formatWave(w, US)?.wave);
  });
});

describe('shorthand fuzz', () => {
  let s = 20261223;
  const rnd = (n: number) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), Math.floor((s / 4294967296) * n));
  const grids = [US, { period: 1 / 3, origin: 0 }, { period: 7.3e-9, origin: 1.1e-3 }, { period: 0.1, origin: -2.7 }];
  const LABELS = ['', 'A', 'read data', 'a,b', '0x1F', 'D_{0}', '[7:0]', '"', '\\'];

  it('valid waves: well-formed segments that survive format → parse', () => {
    const chars = '01xz=23456789.|pnPNhlHLud';
    for (let k = 0; k < 4000; k++) {
      const grid = grids[k % grids.length]!;
      const wave = '01xz=pn'[rnd(7)]! + Array.from({ length: rnd(40) }, () => chars[rnd(chars.length)]).join('');
      const labels = Array.from({ length: rnd(8) }, () => LABELS[rnd(LABELS.length)]!);
      const w = parse(wave, splitData(joinData(labels)), grid);
      w.segments.forEach((g, i) => expect((w.segments[i + 1]?.t ?? w.end) > g.t).toBe(true));
      const f = formatWave(w, grid, undefined, w.gaps);
      expect(f, wave).not.toBeNull();
      expect(f!.wave).toHaveLength(wave.length);
      const again = parse(f!.wave, splitData(joinData(f!.labels)), grid);
      expect(again.segments, `${wave} → ${f!.wave}`).toEqual(w.segments);
      expect(again.end).toBe(w.end);
    }
  });

  it('arbitrary text: a readable message or valid segments, never an exception', () => {
    const pool = '01xz=.|pPnN \t\u00e9\u{1F600}"\\{}[],#q-';
    const chars = [...pool];
    for (let k = 0; k < 4000; k++) {
      const text = Array.from({ length: rnd(12) }, () => chars[rnd(chars.length)]).join('');
      const w = parseWave(text, splitData(text), US);
      if (typeof w === 'string') expect(w.length).toBeGreaterThan(10);
      else expect(w.segments.length).toBeGreaterThan(0);
    }
  });
});
