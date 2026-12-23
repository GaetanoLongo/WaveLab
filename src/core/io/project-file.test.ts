import { describe, expect, it } from 'vitest';
import { defaultGenerator } from '../model/defaults';
import { emptyProject, type GeneratorSignalDef, type Project } from '../model/project';
import { compileSignal } from '../signals/compile';
import { parseProjectFile, ProjectFileError, serializeProject } from './project-file';

function sig(
  id: string,
  kind: Parameters<typeof defaultGenerator>[0],
  patch: (d: GeneratorSignalDef) => void = () => {},
): GeneratorSignalDef {
  const d: GeneratorSignalDef = {
    id,
    name: id,
    unit: 'V',
    locked: false,
    style: { color: '#0072B2', lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
    kind: 'generator',
    ...defaultGenerator(kind),
  };
  patch(d);
  return d;
}

function sample(): Project {
  const p = emptyProject('Inverter study');
  p.signals = [
    sig('a', 'square', (d) => {
      d.name = 'V_{gate}';
      d.timing.delay = 0.001;
      if (d.generator === 'square') d.params.duty = 0.3;
      d.style.dash = 'dashed';
    }),
    sig('b', 'sine', (d) => {
      d.timing.phaseDeg = 120;
      d.locked = true;
      d.window = { mode: 'cycles', start: 0.002, cycles: 3, outside: 'undefined' };
    }),
    sig('c', 'pulse', (d) => {
      if (d.generator === 'pulse') Object.assign(d.params, { rise: 1e-4, fall: 2e-4 });
      d.style.visible = false;
    }),
  ];
  p.figures[0]!.panels[0]!.traces = [{ signalId: 'c' }, { signalId: 'a' }, { signalId: 'b' }];
  p.figures[0]!.mode = 'stacked';
  p.figures[0]!.stylePreset = 'minimal';
  return p;
}

describe('project file round trip (Acceptance Test 7, generator part)', () => {
  it('reconstructs definitions, order, styling and view exactly', () => {
    const p = sample();
    const view = { xRange: [0.001, 0.031] as [number, number], yRanges: { 'stack-a': [-2, 2] as [number, number] } };
    const back = parseProjectFile(serializeProject(p, view));
    expect(back.project.signals).toEqual(p.signals);
    expect(back.project.figures[0]!.panels[0]!.traces).toEqual(p.figures[0]!.panels[0]!.traces);
    expect(back.project.figures[0]!.mode).toBe('stacked');
    expect(back.project.figures[0]!.stylePreset).toBe('minimal');
    expect(back.project.name).toBe('Inverter study');
    expect(back.view).toEqual(view);
  });

  it('reloaded signals evaluate identically', () => {
    const p = sample();
    const back = parseProjectFile(serializeProject(p)).project;
    for (let i = 0; i < p.signals.length; i++) {
      const s0 = compileSignal(p.signals[i]! as GeneratorSignalDef);
      const s1 = compileSignal(back.signals[i]! as GeneratorSignalDef);
      for (const t of [0, 0.0013, 0.0071, 0.0199, 0.05]) {
        expect(Object.is(s1.value(t), s0.value(t))).toBe(true);
      }
    }
  });

  it('stores definitions, not samples', () => {
    const text = serializeProject(sample());
    expect(text).toContain('"generator": "square"');
    expect(text.length).toBeLessThan(6000);
  });
});

describe('project file validation', () => {
  const good = () => JSON.parse(serializeProject(sample()));

  it('rejects non-WaveLab JSON and bad JSON', () => {
    expect(() => parseProjectFile('{"a":1}')).toThrow(/not a WaveLab project/);
    expect(() => parseProjectFile('{nope')).toThrow(ProjectFileError);
  });

  it('refuses files from a newer schema with a clear message', () => {
    const f = good();
    f.schemaVersion = 99;
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/newer WaveLab/);
  });

  it('reports the path of an invalid field', () => {
    const f = good();
    f.project.signals[1].timing.frequency = -5;
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow('signals[1].timing.frequency must be between 1 µHz and 1 THz.');
    const g = good();
    g.project.signals[0].params.duty = 2;
    expect(() => parseProjectFile(JSON.stringify(g))).toThrow(/duty must be between 0 and 1/);
  });

  it('repairs the order list: drops dangling references; signals in no figure stay in none', () => {
    const f = good();
    f.project.figures[0].panels[0].traces = [{ signalId: 'zzz' }, { signalId: 'b' }];
    const p = parseProjectFile(JSON.stringify(f)).project;
    // “Remove from this figure” can leave a signal only in the project: reopening must not move it back.
    expect(p.figures[0]!.panels[0]!.traces.map((t) => t.signalId)).toEqual(['b']);
    expect(p.signals.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('a file that lists no traces at all shows every signal in the first figure', () => {
    const f = good();
    f.project.figures[0].panels[0].traces = [];
    const p = parseProjectFile(JSON.stringify(f)).project;
    expect(p.figures[0]!.panels[0]!.traces.map((t) => t.signalId)).toEqual(['a', 'b', 'c']);
  });

  it('rejects duplicate ids', () => {
    const f = good();
    f.project.signals[1].id = 'a';
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/Duplicate signal id/);
  });
});

describe('derived signals in project files', () => {
  const withDerived = () => {
    const p = sample();
    p.signals.push({
      id: 'd1',
      name: 'PWM',
      unit: 'V',
      locked: false,
      style: { color: '#D55E00', lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
      kind: 'derived',
      expr: '#{b} > #{a}',
      logicHigh: 15,
      logicLow: 0,
      threshold: 0.5,
      resolution: null,
    });
    return p;
  };

  it('round-trips the expression and logic settings', () => {
    const back = parseProjectFile(serializeProject(withDerived())).project;
    expect(back.signals[3]).toEqual(withDerived().signals[3]);
  });

  it('rejects absurdly deep expressions with a message instead of overflowing the call stack', () => {
    for (const expr of ['('.repeat(20000) + '#{b}' + ')'.repeat(20000), Array(20000).fill('#{b}').join(' + '), '-'.repeat(20000) + '#{b}']) {
      const f = JSON.parse(serializeProject(withDerived()));
      f.project.signals[3].expr = expr;
      expect(() => parseProjectFile(JSON.stringify(f))).toThrow(ProjectFileError);
      expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/nested too deeply/);
    }
  });

  it('rejects references to missing signals', () => {
    const f = JSON.parse(serializeProject(withDerived()));
    f.project.signals[3].expr = '#{zzz} + 1';
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/uses a signal that is not in the file/);
  });

  it('rejects circular dependencies', () => {
    const f = JSON.parse(serializeProject(withDerived()));
    f.project.signals.push({ ...f.project.signals[3], id: 'd2', expr: '#{d1} + #{d3}' });
    f.project.signals.push({ ...f.project.signals[3], id: 'd3', expr: '#{d2} * 2' });
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/circular dependency/);
  });

  it('rejects unparsable expressions', () => {
    const f = JSON.parse(serializeProject(withDerived()));
    f.project.signals[3].expr = '#{a} +';
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/expr is invalid: Expression is incomplete/);
  });
});

describe('style and axis settings in project files', () => {
  it('round-trip and validate', () => {
    const p = sample();
    p.figures[0]!.style = { font: 'serif', fontSize: 14, legend: 'bottom-left', gridOpacity: 0.3, background: null, margins: 'wide', lineScale: 1.5 };
    p.figures[0]!.axes = { x: { title: 't', tickStep: 0.005, decimals: 1 }, y: { 'stack-a': { log: true, title: 'V_{a}' } } };
    const back = parseProjectFile(serializeProject(p)).project.figures[0]!;
    expect(back.style).toEqual(p.figures[0]!.style);
    expect(back.axes).toEqual(p.figures[0]!.axes);
    p.figures[0]!.title = { text: 'V_{out}', font: 'serif', size: 22, bold: true, italic: false, align: 'left' };
    p.figures[0]!.axes!.y!['stack-a'] = { panelTitle: 'Buck', yTitleHorizontal: true };
    const again = parseProjectFile(serializeProject(p)).project.figures[0]!;
    expect(again.title).toEqual(p.figures[0]!.title);
    expect(again.axes!.y!['stack-a']).toEqual({ panelTitle: 'Buck', yTitleHorizontal: true });
    const bad = JSON.parse(serializeProject(p));
    bad.project.figures[0].title.font = 'comic';
    expect(() => parseProjectFile(JSON.stringify(bad))).toThrow(/title.font/);
    const f = JSON.parse(serializeProject(p));
    f.project.figures[0].style.legend = 'middle';
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/legend is not a valid position/);
  });
});

describe('new generators in project files (M10)', () => {
  it('round-trip exponential, damped, piecewise and bits; reject bad bits', () => {
    const p = sample();
    p.signals = [
      sig('e', 'exponential', (d) => d.generator === 'exponential' && Object.assign(d.params, { initial: 2, final: -1, tau: 0.003 })),
      sig('d', 'damped', (d) => (d.timing.frequency = 200)),
      sig('p', 'piecewise', (d) => d.generator === 'piecewise' && (d.params.interp = 'step')),
      sig('b', 'bits', (d) => d.generator === 'bits' && Object.assign(d.params, { bits: '1101', encoding: 'manchester', repeat: true })),
    ];
    p.figures[0]!.panels[0]!.traces = p.signals.map((s) => ({ signalId: s.id }));
    const back = parseProjectFile(serializeProject(p)).project;
    expect(back.signals).toEqual(p.signals);
    const f = JSON.parse(serializeProject(p));
    f.project.signals[3].params.bits = '10a1';
    expect(() => parseProjectFile(JSON.stringify(f))).toThrow(/only 0 and 1/);
    const g = JSON.parse(serializeProject(p));
    g.project.signals[2].params.points = [[0.01, 0], [0, 1]];
    expect(() => parseProjectFile(JSON.stringify(g))).toThrow(/sorted by time/);
  });
});

describe('new generator kinds round-trip (F2)', () => {
  it('chirp, noise and PRBS survive save/open unchanged', () => {
    const p = emptyProject();
    for (const kind of ['chirp', 'noise', 'prbs'] as const) {
      const id = `s-${kind}`;
      p.signals.push({ id, name: kind, unit: 'V', locked: false, style: { color: '#000000', lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true }, kind: 'generator', ...defaultGenerator(kind) });
      p.figures[0]!.panels[0]!.traces.push({ signalId: id });
    }
    const back = parseProjectFile(serializeProject(p)).project;
    expect(back.signals).toEqual(p.signals);
  });
});

describe('timing lanes in the file', () => {
  const withLanes = (lanes: unknown) => {
    const p = sample();
    p.figures[0]!.panels[0]!.traces = p.signals.map((s) => ({ signalId: s.id }));
    const f = JSON.parse(serializeProject(p));
    f.project.figures[0].lanes = lanes;
    return JSON.stringify(f);
  };

  it('save → open keeps every lane field', () => {
    const lanes = {
      a: { display: 'logic', threshold: 2.5, arrows: 'rise', space: 2 },
      b: { display: 'bus', busFormat: 'hex' },
      c: { display: 'analog' },
    };
    const once = parseProjectFile(withLanes(lanes)).project;
    expect(once.figures[0]!.lanes).toEqual(lanes);
    expect(parseProjectFile(serializeProject(once)).project).toEqual(once);
  });

  it('drops lanes of signals that are not in the figure, and unknown fields', () => {
    const lanes = parseProjectFile(withLanes({ a: { display: 'logic', extra: 1 }, gone: { display: 'logic' } })).project.figures[0]!.lanes;
    expect(lanes).toEqual({ a: { display: 'logic' } });
  });

  it('refuses invalid values with the path in the message', () => {
    for (const [lane, field] of [
      [{ display: 'wave' }, 'display'],
      [{}, 'display'],
      [{ display: 'bus', busFormat: 'octal' }, 'busFormat'],
      [{ display: 'logic', threshold: 'x' }, 'threshold'],
      [{ display: 'logic', arrows: 'both' }, 'arrows'],
      [{ display: 'logic', space: 0.5 }, 'space'],
      [{ display: 'logic', space: 1e9 }, 'space'],
    ] as const) {
      expect(() => parseProjectFile(withLanes({ a: lane }))).toThrow(new RegExp(`lanes\\.a\\.${field}`));
    }
    expect(() => parseProjectFile(withLanes([]))).toThrow(ProjectFileError);
  });
});

describe('cycle grid and gap marks in the file', () => {
  const withFigure = (patch: Record<string, unknown>) => {
    const f = JSON.parse(serializeProject(sample()));
    Object.assign(f.project.figures[0], patch);
    return parseProjectFile(JSON.stringify(f)).project;
  };
  const CYCLES = { period: 1e-6, origin: -2e-6, head: { text: 'T_{0}', tick: 0, every: 5 }, foot: { tock: -3 } };

  it('save → open keeps every field', () => {
    const p = withFigure({ cycles: CYCLES });
    expect(p.figures[0]!.cycles).toEqual(CYCLES);
    expect(parseProjectFile(serializeProject(p)).project).toEqual(p);
    const on = sample().signals[0]!.id;
    const gap = { id: 'n', kind: 'gap', on, t0: 1, t1: 1, y0: 0, y1: 0, text: '', color: '#1c2330' };
    const g = withFigure({ annotations: [gap, { ...gap, id: 'm', on: 'gone' }] });
    expect(g.figures[0]!.annotations).toEqual([gap]);
    expect(parseProjectFile(serializeProject(g)).project).toEqual(g);
  });

  it('refuses invalid values with the path in the message', () => {
    for (const [c, msg] of [
      [3, /cycles/], [{ ...CYCLES, period: 0 }, /cycles\.period/], [{ period: 1 }, /cycles\.origin/], [{ ...CYCLES, head: 1 }, /cycles\.head/],
      [{ ...CYCLES, head: { tick: 0.5 } }, /head\.tick/], [{ ...CYCLES, foot: { every: 0 } }, /foot\.every/], [{ ...CYCLES, foot: { text: 1 } }, /foot\.text/],
    ] as const) expect(() => withFigure({ cycles: c }), JSON.stringify(c)).toThrow(msg);
  });
});

describe('anchored annotations in the file', () => {
  const on = sample().signals[0]!.id;
  const A = { id: 'n', kind: 'arrow', on, t0: 1, t1: 2, y0: 0, y1: 0, text: 't = {Δt}', color: '#1c2330', a0: { signal: on, dir: 'rise', index: 3, at: 'end' }, a1: { signal: on, dir: 'any', index: null }, shape: '-~', heads: 'both' };
  const read = (a: Record<string, unknown>) => {
    const f = JSON.parse(serializeProject(sample()));
    f.project.figures[0].annotations = [a];
    return parseProjectFile(JSON.stringify(f)).project;
  };

  it('save → open keeps every field; an end on a missing signal becomes free', () => {
    const p = read(A);
    expect(p.figures[0]!.annotations).toEqual([A]);
    expect(parseProjectFile(serializeProject(p)).project).toEqual(p);
    const { a1: _gone, ...rest } = A;
    expect(read({ ...A, a1: { ...A.a1, signal: 'gone' } }).figures[0]!.annotations).toEqual([rest]);
  });

  it('refuses invalid values with the path in the message', () => {
    for (const [patch, msg] of [
      [{ a0: 3 }, /a0/], [{ a0: { ...A.a0, dir: 'up' } }, /a0\.dir/], [{ a0: { ...A.a0, index: 0.5 } }, /a0\.index/], [{ a1: { ...A.a0, at: 'x' } }, /a1\.at/],
      [{ shape: '~~' }, /shape/], [{ heads: 1 }, /heads/],
    ] as const) expect(() => read({ ...A, ...patch }), JSON.stringify(patch)).toThrow(msg);
  });
});

describe('timing signals in the file', () => {
  const FULL = {
    id: 't', name: 'DATA', unit: '', locked: false,
    style: { color: '#0072B2', lineWidth: 1.6, dash: 'solid', visible: true, showInLegend: true },
    kind: 'timing', timing: { delay: 1e-6 },
    segments: [
      { t: 0, state: '0' }, { t: 1e-6, state: 'z' }, { t: 2e-6, state: 'x', early: 1e-8, late: 0 },
      { t: 3e-6, state: 'bus', label: 'D_{0}', value: 171, fill: '4' }, { t: 4e-6, state: 'bus', fill: '#a1B2c3' }, { t: 5e-6, state: '1', arrow: true },
    ],
    end: 6e-6, low: 0, high: 3.3, transition: 2e-9, grid: { period: 1e-6, origin: 0 },
  };
  const file = (patch: Record<string, unknown> = {}) => {
    const f = JSON.parse(serializeProject(sample()));
    f.project.signals.push({ ...structuredClone(FULL), ...patch });
    f.project.figures[0].panels[0].traces.push({ signalId: 't' });
    f.project.figures[0].lanes = { t: { display: 'analog' } };
    return JSON.stringify(f);
  };
  const read = (patch?: Record<string, unknown>) => parseProjectFile(file(patch)).project.signals.find((s) => s.id === 't')!;

  it('save → open keeps every field, with schema version 1', () => {
    const p = parseProjectFile(file()).project;
    expect(p.signals.find((s) => s.id === 't')).toEqual(FULL);
    expect(p.figures[0]!.lanes).toEqual({ t: { display: 'analog' } });
    const text = serializeProject(p);
    expect(JSON.parse(text).schemaVersion).toBe(1);
    expect(parseProjectFile(text).project).toEqual(p);
  });

  it('optional fields may be left out; unknown ones are dropped', () => {
    const s = read({ segments: [{ t: 0, state: '1', extra: 1 }], transition: undefined, grid: undefined, extra: 1 });
    const { grid: _, ...rest } = FULL;
    expect(s).toEqual({ ...rest, segments: [{ t: 0, state: '1' }], transition: 0 });
    expect(s.kind === 'timing' && compileSignal(s).value(2e-6)).toBe(3.3);
  });

  it('refuses invalid values with the path in the message', () => {
    const seg = (over: Record<string, unknown>) => ({ segments: [{ t: 0, state: 'bus', ...over }] });
    for (const [patch, msg] of [
      [{ segments: [] }, /segments needs at least one/],
      [{ segments: {} }, /segments/],
      [{ segments: [{ t: 0, state: '0' }, { t: 0, state: '1' }] }, /sorted by time/],
      [{ segments: [{ t: 1e-6, state: '0' }, { t: 0, state: '1' }] }, /sorted by time/],
      [seg({ state: 'q' }), /segments\[0\]\.state/],
      [seg({ state: 1 }), /segments\[0\]\.state/],
      [seg({ t: null }), /segments\[0\]\.t/],
      [seg({ t: -1e9 }), /segments\[0\]\.t/],
      [seg({ label: 5 }), /segments\[0\]\.label/],
      [seg({ label: 'x'.repeat(201) }), /segments\[0\]\.label/],
      [seg({ value: 'x' }), /segments\[0\]\.value/],
      [seg({ fill: '2' }), /segments\[0\]\.fill/],
      [seg({ fill: 'red' }), /segments\[0\]\.fill/],
      [seg({ arrow: 'up' }), /segments\[0\]\.arrow/],
      [seg({ early: -1 }), /segments\[0\]\.early/],
      [seg({ late: 'x' }), /segments\[0\]\.late/],
      [{ end: 5e-6 }, /end must be after/],
      [{ end: undefined }, /end/],
      [{ low: undefined }, /low/],
      [{ high: 'x' }, /high/],
      [{ transition: -1 }, /transition/],
      [{ timing: undefined }, /timing/],
      [{ timing: { delay: 'x' } }, /timing\.delay/],
      [{ grid: { period: 0, origin: 0 } }, /grid\.period/],
      [{ grid: { period: 1 } }, /grid\.origin/],
      [{ id: '' }, /id must not be empty/],
    ] as const) {
      expect(() => read(patch), JSON.stringify(patch)).toThrow(ProjectFileError);
      expect(() => read(patch), JSON.stringify(patch)).toThrow(msg);
    }
  });
});
