import { beforeEach, describe, expect, it } from 'vitest';
import { parseProjectFile, serializeProject } from '../core/io/project-file';
import { exportText, importText, parseWaveJson, type WaveDoc } from '../core/io/wavejson';
import type { Figure, TimingSignalDef } from '../core/model/project';
import { actions, activeFigure, editor } from './store';
import { defaultExportCycle, exportWaveJson } from './waveJson';

const st = () => editor.getState();
const fig = () => activeFigure(st().project, st().activeFigureId);
const sig = (name: string) => st().project.signals.find((s) => s.name === name) as TimingSignalDef;
const doc = (x: unknown): WaveDoc => {
  const d = parseWaveJson(typeof x === 'string' ? x : JSON.stringify(x));
  if (typeof d === 'string') throw new Error(d);
  return d;
};
const load = (x: unknown, period = 1e-6) => {
  actions.newProject();
  const err = actions.importWaveJson(typeof x === 'string' ? x : JSON.stringify(x), period, st().activeFigureId);
  if (err) throw new Error(err);
};
const write = (period?: number) => exportWaveJson(st().project.signals, fig(), period ?? defaultExportCycle(st().project.signals, fig()));
/** The project without its random ids. */
const shape = () => {
  const ids = new Map<string, string>();
  const f: Partial<Figure> = structuredClone(fig());
  delete f.name;
  const text = JSON.stringify({ signals: st().project.signals, f });
  return text.replace(/"((?:s|g|f|a|d)-?[A-Za-z0-9_-]{4,})"/g, (_m, id: string) => `"#${ids.get(id) ?? (ids.set(id, String(ids.size)), ids.get(id))}"`);
};

const files = import.meta.glob('/docs/design/timing/wavejson/*.json', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;

beforeEach(() => actions.newProject());

describe('WaveJSON import', () => {
  it('makes a signal per lane, groups, empty rows, shifts, periods, gaps and cycle numbers', () => {
    load(`{signal: [{name:'clk', wave:'P..|'}, {}, ['Bus', {name:'a_bus', wave:'x=.x', data:'D_0 b', phase:-0.5}, ['In', {name:'q[1]', wave:'01', period:2}]], {}, {wave:'z.'}],
      head:{text:'T', tick:0}, foot:{tock:3, every:2}}`, 2e-6);
    const p = st().project;
    expect(p.signals.map((s) => s.name)).toEqual(['clk', 'a\\_bus', 'q(1)', 'Lane 4']);
    expect(fig().panels.map((g) => [g.name, g.share, g.traces.length])).toEqual([[undefined, false, 1], ['Bus', true, 1], ['Bus · In', true, 1], [undefined, false, 1]]);
    expect(fig().mode).toBe('stacked');
    expect(sig('a\\_bus').timing.delay).toBe(1e-6);
    expect(sig('a\\_bus').segments[1]).toMatchObject({ t: 2e-6, state: 'bus', label: 'D_0' });
    expect(sig('q(1)')).toMatchObject({ end: 8e-6, grid: { period: 4e-6 } });
    expect(fig().lanes).toEqual({ [sig('a\\_bus').id]: { display: 'bus', space: 1 }, [sig('Lane 4').id]: { display: 'logic', space: 1 } });
    expect(fig().annotations).toMatchObject([{ kind: 'gap', on: sig('clk').id, t0: 7e-6 }]);
    expect(fig().cycles).toEqual({ period: 2e-6, origin: 0, head: { text: 'T', tick: 0 }, foot: { tock: 3, every: 2 } });
    expect(st().view.xRange).toEqual([0, 9e-6]);
    expect(st().notice).toMatch(/Groups inside groups/);
    actions.undo();
    expect(st().project.signals).toHaveLength(0);
    expect(fig().cycles).toBeUndefined();
  });

  it('goes into a new figure or an existing one, in one undo step', () => {
    load({ signal: [{ name: 'a', wave: '01' }] });
    const first = st().activeFigureId;
    expect(actions.importWaveJson('{signal:[{name:"a",wave:"10"}]}', 1e-6, null)).toBeNull();
    expect(st().project.figures).toHaveLength(2);
    expect(st().activeFigureId).not.toBe(first);
    expect(st().project.signals.map((s) => s.name)).toEqual(['a', 'a 2']);
    actions.undo();
    expect(st().project.figures).toHaveLength(1);
    expect(actions.importWaveJson('{signal:[{name:"b",wave:"10"}]}', 5e-6, first)).toBeNull();
    expect(fig().cycles!.period).toBe(1e-6);
    expect(st().notice).toMatch(/keeps the cycle grid/);
  });

  it('attaches connectors to the edges of their points, and writes them back', () => {
    load(files['/docs/design/timing/wavejson/arcs.json']!);
    const [clk, d, q] = [sig('CLK').id, sig('D').id, sig('Q').id];
    expect(fig().annotations).toMatchObject([
      { kind: 'arrow', text: 't_{SU}', shape: '-', heads: 'both', a0: { signal: d, dir: 'any', index: 0 }, a1: { signal: clk, dir: 'rise', index: 1 } },
      { text: 't_{H}', a0: { signal: clk, dir: 'rise', index: 1 }, a1: { signal: d, dir: 'any', index: 1 } },
      { text: 't_{PD}', shape: '-~', heads: 'end', a0: { signal: clk }, a1: { signal: q, dir: 'any', index: 0 } },
    ]);
    expect(fig().annotations!.map((a) => [a.t0, a.t1].map((t) => Number((t * 1e6).toFixed(9))))).toEqual([[1, 2], [2, 3], [2, 2.2]]);
    expect(JSON.parse(write().text).edge).toEqual(['A<->B tSU', 'B<->C tH', 'B-~>D tPD']);
    expect(write().notes).toEqual([]);
  });

  it('points without a connector become texts, unknown ones are reported', () => {
    load(`{signal:[{name:'a', wave:'01.0', node:'.xYz'}], edge:['x~>q lost', 'x=>z', 'x-|z t_su max']}`);
    expect(fig().annotations).toMatchObject([{ kind: 'arrow', shape: '-|', heads: 'none', text: 't\\_su max', a0: { dir: 'rise' }, a1: { dir: 'fall' } }]);
    expect(st().notice).toMatch(/x~>q lost.*x=>z/);
    load(`{signal:[{name:'a', wave:'01.0', node:'.xYz'}]}`);
    expect(fig().annotations!.map((a) => [a.kind, a.text, a.a0?.index])).toEqual([['text', 'x', 0], ['text', 'z', 0]]);
    expect(JSON.parse(write().text).signal[0].node).toBe('.x.z');
    actions.addAnnotation({ kind: 'dim-t', on: null, t0: 0, t1: 1e-6, y0: 0, y1: 0, text: '', color: '#1c2330' });
    expect(write().notes.join(' ')).toMatch(/1 annotation is not in the file/);
  });

  it('refuses bad input with the reason and changes nothing', () => {
    load({ signal: [{ name: 'a', wave: '01' }] });
    const before = st();
    for (const [text, msg] of [
      ['', /Paste/], ['{signal', /not valid JSON.*line 1/], ['[]', /object/], ['{}', /“signal” is missing/], ['{reg:[]}', /register/], ['{signal:[]}', /no lane/], ['{signal:[{name:"x"}]}', /no lane/],
      ['{signal:[1]}', /signal\[0\]/], ['{signal:[{name:"x",wave:3}]}', /“x”: “wave” must be a text/], ['{signal:[{name:"ok",wave:"01"},{name:"x",wave:"0?"}]}', /“x”: “\?” \(character 2\)/],
      ['{signal:[{wave:"01",phase:"q"}]}', /phase/], ['{signal:[{wave:"01",period:0}]}', /period/], ['{signal:[{wave:"=",data:{}}]}', /data/], ['{signal:[{wave:"01",phase:1e30}]}', /beyond/],
      [JSON.stringify({ signal: Array(501).fill({ wave: '0' }) }), /More than 500/], [JSON.stringify({ signal: [{ name: 'n'.repeat(201), wave: '0' }] }), /longer than 200/],
    ] as const) {
      expect(actions.importWaveJson(text, 1e-6, null), text.slice(0, 40)).toMatch(msg);
    }
    expect(actions.importWaveJson('{signal:[{wave:"01"}]}', 0, null)).toMatch(/period/);
    expect(st()).toBe(before);
  });

  it('says what it reads only in part', () => {
    expect(doc({ signal: [{ name: 'a', wave: 'ud' }, { name: 'gone' }], head: { tick: 'x y' } }).notes).toHaveLength(3);
    expect(doc({ signal: [{ name: ['tspan', { class: 'h3' }, 'A', ['tspan', 'B']], wave: '0' }] }).blocks[0]!.rows[0]!.name).toBe('AB');
  });
});

describe('texts', () => {
  it('survive export and import', () => {
    for (const l of ['clk', 'V_a', 'V_{out}', 'clk\\_en', 'D_{0}', 'V_grid', 'a\\^b', '\\omega_0', 'x_', 'I^2', 'a_b_c', '50 %']) {
      const back = importText(exportText(l));
      expect(importText(exportText(back)), l).toBe(back);
      if (!['V_grid', 'x_', 'a_b_c'].includes(l)) expect(back, l).toBe(l);
    }
    expect([importText('clk_en'), importText('V_a'), importText('D_{0}'), importText('x_y_z')]).toEqual(['clk\\_en', 'V_a', 'D_{0}', 'x\\_y\\_z']);
    expect(exportText('clk\\_en')).toBe('clk_en');
  });
});

describe('WaveJSON export', () => {
  it('export → import gives the same project for lanes on the cycle grid (all fixtures)', () => {
    const own = `{signal:[{name:'P', wave:'P..Pp|'}, {}, {}, ['G', {name:'H', wave:'lHL.h|z', phase:0.3}, {name:'D', wave:'x9=z', data:['a b', 'V_{x}'], period:3}]], head:{text:'f_{clk}', tick:2, every:2}}`;
    const all = [...Object.values(files), own];
    expect(all).toHaveLength(6);
    for (const f of all) {
      for (const T of [1e-6, 1 / 3, 7.3e-9]) {
        load(f, T);
        const once = shape();
        const w = write();
        expect(w.notes).toEqual([]);
        load(w.text, T);
        expect(shape()).toBe(once);
        // It is a valid project file too.
        expect(parseProjectFile(serializeProject(st().project)).project).toEqual(st().project);
      }
    }
  });

  it('rounds times off the grid and says so, and lists the other signals', () => {
    load({ signal: [{ name: 'a', wave: '010101' }] });
    actions.addSignal('sine');
    const a = sig('a');
    actions.moveTransition(a.id, 2, 2.2e-6);
    actions.setSegments(a.id, [...sig('a').segments.slice(0, 3), { t: 3e-6, state: 'x', late: 1e-9 }, { t: 3.1e-6, state: '1' }]);
    const w = write();
    expect(JSON.parse(w.text).signal).toEqual([{ name: 'a', wave: '0101..' }]);
    expect(w.skipped).toEqual(['Sine']);
    expect(w.notes.join(' ')).toMatch(/up to 200 ns.*1 short state left out.*timing uncertainty/);
    expect(JSON.parse(write(2e-6).text).signal[0]).toMatchObject({ period: 0.5 });
    expect(write(3e-6).notes.join()).toMatch(/rounded.*cycle numbers|rounded/);
    actions.setCycles({ period: 1e-6, origin: 0, head: { tick: 0 } });
    expect(write(3e-6).notes.join()).toMatch(/cycle numbers/);
  });
});

describe('import fuzz', () => {
  let s = 20261224;
  const rnd = (n: number) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), Math.floor((s / 4294967296) * n));
  const pick = <T,>(a: readonly T[]) => a[rnd(a.length)]!;

  it('random documents: a readable message or a project that can be saved, opened and exported', () => {
    const wave = () => pick(['0', '1', 'x', 'z', '=', 'P', 'n', '', '.']) + Array.from({ length: rnd(12) }, () => pick([...'01xz=3459.|pPnNhHlLud', rnd(40) ? '.' : '?'])).join('');
    const junk = () => pick([null, 1, -1, 0.5, '', 'x', [], {}, true, 1e300, '0.5']);
    const lane = (): unknown => {
      const l: Record<string, unknown> = { name: pick(['a', 'clk_en', 'V_{x}', 'q[3:0]', '', '\\_', '#{x}']), wave: wave() };
      if (!rnd(3)) l.data = pick([['a', 'b_c'], 'x y z', [1, null, {}], '']);
      if (!rnd(4)) l.phase = pick([0.5, -0.4, 1 / 3, -20, '0.25']);
      if (!rnd(4)) l.period = pick([1, 2, 0.5, 3]);
      if (!rnd(12)) l[pick(['name', 'wave', 'data', 'phase', 'period', 'node'])] = junk();
      return rnd(8) ? l : {};
    };
    const list = (depth: number): unknown[] => Array.from({ length: 1 + rnd(4) }, () => (depth && !rnd(4) ? [pick(['G', 'g_h', 7]), ...list(depth - 1)] : rnd(60) ? lane() : junk()));
    let read = 0;
    for (let k = 0; k < 600; k++) {
      const d: Record<string, unknown> = { signal: list(2) };
      if (!rnd(3)) d.head = pick([{ tick: 0 }, { text: 'a_b', tock: 3 }, { tick: 'x' }, junk()]);
      if (!rnd(3)) d.edge = pick([['a~>b t'], junk()]);
      if (!rnd(3)) d.config = pick([{ hscale: 2 }, { hscale: 'x' }, junk()]);
      actions.newProject();
      const before = st().project;
      const text = JSON.stringify(d);
      const err = actions.importWaveJson(text, 1e-6, st().activeFigureId);
      if (err) {
        expect(err.length).toBeGreaterThan(10);
        expect(st().project).toBe(before);
        continue;
      }
      read++;
      expect(parseProjectFile(serializeProject(st().project)).project, text).toEqual(st().project);
      const once = shape();
      const w = write();
      load(w.text);
      expect(shape(), `${text}\n${w.text}`).toBe(once);
    }
    expect(read).toBeGreaterThan(200);
  });

  it('damaged text never throws', () => {
    const src = Object.values(files);
    for (let k = 0; k < 2000; k++) {
      let t = pick(src);
      for (let i = 0; i <= rnd(4); i++) {
        const at = rnd(t.length);
        t = t.slice(0, at) + pick(['', '"', '{', ']', ',', "'", '\\', '//', 'x', '\n', '1e999']) + t.slice(at + rnd(3));
      }
      const r = parseWaveJson(t);
      if (typeof r === 'string') expect(r.length).toBeGreaterThan(10);
    }
  });
});
