import { beforeEach, describe, expect, it } from 'vitest';
import { formatWave } from '../core/io/wavejson';
import { parseProjectFile, serializeProject } from '../core/io/project-file';
import type { DerivedSignalDef, GeneratorSignalDef, TimingSignalDef } from '../core/model/project';
import { compiled } from './compiled';
import { actions, canRedo, editor, exprToDisplay, figureGroups, findSignal, isDirty, orderedSignals, timingGrid } from './store';

const st = () => editor.getState();
const g = (id: string | null) => findSignal(st().project, id) as GeneratorSignalDef;

beforeEach(() => actions.newProject());

describe('editor store', () => {
  it('adds signals with unique names, palette colours and selection', () => {
    const a = actions.addSignal('sine');
    const b = actions.addSignal('sine');
    const names = orderedSignals(st().project).map((s) => s.name);
    expect(names).toEqual(['Sine', 'Sine 2']);
    expect(st().selectedId).toBe(b);
    expect(g(a).style.color).not.toBe(g(b).style.color);
  });

  it('fits the view to the first signal', () => {
    actions.setXRange([5, 6]);
    actions.addSignal('square');
    expect(st().view.xRange).toEqual([0, 0.04]);
  });

  it('undo/redo restores documents and selection stays valid', () => {
    const a = actions.addSignal('sine');
    actions.updateGenerator(a, (s) => void (s.timing.frequency = 60));
    expect(g(a).timing.frequency).toBe(60);
    actions.undo();
    expect(g(a).timing.frequency).toBe(50);
    actions.undo();
    expect(st().project.signals).toHaveLength(0);
    expect(st().selectedId).toBeNull();
    actions.redo();
    actions.redo();
    expect(g(a).timing.frequency).toBe(60);
    expect(canRedo(st())).toBe(false);
  });

  it('a new edit clears the redo stack', () => {
    const a = actions.addSignal('sine');
    actions.updateGenerator(a, (s) => void (s.name = 'X'));
    actions.undo();
    actions.updateGenerator(a, (s) => void (s.name = 'Y'));
    expect(canRedo(st())).toBe(false);
  });

  it('coalesces rapid edits with the same key into one undo step', () => {
    const a = actions.addSignal('square');
    for (const d of [0.4, 0.3, 0.2]) {
      actions.updateGenerator(
        a,
        (s) => {
          if (s.generator === 'square') s.params.duty = d;
        },
        'duty',
      );
    }
    actions.undo();
    const s = g(a);
    expect(s.generator === 'square' && s.params.duty).toBe(0.5);
  });

  it('tracks unsaved changes, including undo back to the saved state', () => {
    expect(isDirty(st())).toBe(false);
    actions.addSignal('sine');
    expect(isDirty(st())).toBe(true);
    actions.markSaved();
    expect(isDirty(st())).toBe(false);
    actions.setMode('stacked');
    expect(isDirty(st())).toBe(true);
    actions.undo();
    expect(isDirty(st())).toBe(false);
  });

  it('view changes are not undoable and do not mark the project dirty', () => {
    actions.addSignal('sine');
    actions.markSaved();
    actions.setXRange([1, 2]);
    expect(isDirty(st())).toBe(false);
    expect(st().past).toHaveLength(1);
  });

  it('locked signals reject edits and deletion but can be hidden/unlocked', () => {
    const a = actions.addSignal('sine');
    actions.toggleLock(a);
    actions.updateGenerator(a, (s) => void (s.name = 'Nope'));
    actions.deleteSignal(a);
    expect(g(a).name).toBe('Sine');
    expect(st().notice).toMatch(/locked/);
    actions.toggleVisible(a);
    expect(g(a).style.visible).toBe(false);
    actions.toggleLock(a);
    actions.deleteSignal(a);
    expect(st().project.signals).toHaveLength(0);
  });

  it('duplicate inserts after the original; copy/paste creates an independent copy', () => {
    const a = actions.addSignal('sine');
    const b = actions.addSignal('square');
    actions.duplicate(a);
    expect(orderedSignals(st().project).map((s) => s.name)).toEqual(['Sine', 'Sine copy', 'Square']);
    actions.copy(b);
    actions.updateGenerator(b, (s) => void (s.timing.frequency = 1000));
    actions.paste();
    const pasted = g(st().selectedId);
    expect(pasted.timing.frequency).toBe(50); // snapshot taken at copy time
    expect(pasted.id).not.toBe(b);
  });

  it('delete selects the neighbour', () => {
    const a = actions.addSignal('sine');
    const b = actions.addSignal('square');
    const c = actions.addSignal('triangle');
    actions.deleteSignal(b);
    expect(st().selectedId).toBe(c);
    actions.deleteSignal(c);
    expect(st().selectedId).toBe(a);
  });

  it('reorders signals', () => {
    const a = actions.addSignal('sine');
    actions.addSignal('square');
    actions.addSignal('triangle');
    actions.reorder(a, 2);
    expect(orderedSignals(st().project).map((s) => s.name)).toEqual(['Square', 'Triangle', 'Sine']);
  });

  it('invert mirrors the waveform around zero', () => {
    const a = actions.addSignal('square');
    actions.updateGenerator(a, (s) => {
      if (s.generator === 'square') Object.assign(s.params, { high: 5, low: 0 });
    });
    actions.invert(a);
    const s = g(a);
    expect(s.generator === 'square' && [s.params.high, s.params.low]).toEqual([-5, 0]);
  });
});

describe('positioning and alignment (M4)', () => {
  it('a drag gesture is one undo step regardless of duration', () => {
    const a = actions.addSignal('sine');
    for (const d of [0.001, 0.002, 0.003]) actions.setDelay(a, d, 'drag:a:1');
    expect(g(a).timing.delay).toBe(0.003);
    actions.undo();
    expect(g(a).timing.delay).toBe(0);
  });

  it('aligns rising edges by moving the delay only', () => {
    const ref = actions.addSignal('square');
    const sig = actions.addSignal('square');
    actions.updateGenerator(ref, (s) => void (s.timing.delay = 0.003));
    actions.updateGenerator(sig, (s) => void (s.timing.phaseDeg = 45));
    actions.setXRange([0, 0.04]);
    const msg = actions.alignFeature(sig, ref, 'rise');
    expect(msg).toMatch(/Aligned/);
    const s = g(sig);
    expect(s.timing.phaseDeg).toBe(45); // phase untouched
    expect(s.timing.frequency).toBe(50); // frequency untouched
    // Rising edges now coincide: net shift equals the reference's (modulo a period).
    const shift = s.timing.delay - 45 / 360 / 50 - 0.003;
    expect(Math.abs(shift - Math.round(shift / 0.02) * 0.02)).toBeLessThan(1e-12);
  });

  it('reports when a feature kind does not exist', () => {
    const ref = actions.addSignal('square');
    const sig = actions.addSignal('sine');
    expect(actions.alignFeature(sig, ref, 'rise')).toMatch(/no rising edges/);
  });

  it('sets a phase difference via the phase parameter (Acceptance Test 2 workflow)', () => {
    const ref = actions.addSignal('sine');
    const sig = actions.addSignal('sine');
    actions.setPhaseDifference(sig, ref, 120);
    const s = g(sig);
    expect(s.timing.phaseDeg).toBeCloseTo(120, 9);
    expect(s.timing.delay).toBe(0);
    expect(s.timing.frequency).toBe(50);
  });

  it('refuses a phase difference between different frequencies', () => {
    const ref = actions.addSignal('sine');
    const sig = actions.addSignal('sine');
    actions.updateGenerator(sig, (s) => void (s.timing.frequency = 60));
    expect(actions.setPhaseDifference(sig, ref, 30)).toMatch(/same frequency/);
  });
});

describe('derived signals (M6)', () => {
  const d = (id: string | null) => findSignal(st().project, id) as DerivedSignalDef;
  const ev = (id: string | null) => compiled(findSignal(st().project, id)!, st().project);

  it('binary operations use the selected signal and the next one; results chain', () => {
    const a = actions.addSignal('sine');
    const b = actions.addSignal('square');
    actions.select(a);
    const diff = actions.addDerived((x, y) => `${x} - ${y}`, 2, 'Difference')!;
    expect(exprToDisplay(st().project, d(diff).expr)).toBe('Sine - Square');
    expect(st().selectedId).toBe(diff);
    const abs = actions.addDerived((x) => `abs(${x})`, 1, 'Abs')!;
    expect(exprToDisplay(st().project, d(abs).expr)).toBe('abs(Difference)');
    expect(ev(abs).value(0.0025)).toBeCloseTo(Math.abs(Math.sin(Math.PI / 4) - 1), 12);
    void b;
  });

  it('expressions use names in the editor and ids in storage (renames are safe)', () => {
    const a = actions.addSignal('sine');
    actions.addSignal('square');
    const x = actions.addDerived((p) => p, 1, 'Expression')!;
    expect(actions.setExpression(x, 'Vout = Sine * 2 + [Square]')).toBeNull();
    expect(d(x).name).toBe('Vout');
    expect(d(x).expr).toMatch(/^#\{s-[^}]+\} \* 2 \+ #\{s-[^}]+\}$/);
    actions.updateGenerator(a, (s) => void (s.name = 'V_{in}'));
    expect(exprToDisplay(st().project, d(x).expr)).toBe('[V_{in}] * 2 + Square');
  });

  it('reports parse errors with positions and refuses cycles / self references', () => {
    actions.addSignal('sine');
    const x = actions.addDerived((p) => p, 1, 'X')!;
    const y = actions.addDerived((p) => `${p} * 2`, 1, 'Y')!; // Y uses X
    expect(actions.setExpression(x, 'Sine + Nope')).toEqual({ message: 'Unknown signal “Nope”', pos: 7 });
    expect(actions.setExpression(x, 'X + 1')?.message).toMatch(/cannot use itself/);
    expect(actions.setExpression(x, 'Y + 1')?.message).toMatch(/circular/);
    void y;
  });

  it('a signal used by others cannot be deleted', () => {
    const a = actions.addSignal('sine');
    actions.addDerived((p) => `abs(${p})`, 1, 'Abs');
    actions.deleteSignal(a);
    expect(findSignal(st().project, a)).toBeDefined();
    expect(st().alert?.message).toMatch(/used by another waveform/);
    expect(st().alert?.items).toEqual(['Abs']);
  });

  it('editing an input recompiles its dependents', () => {
    const a = actions.addSignal('sine');
    const x = actions.addDerived((p) => `${p} * 10`, 1, 'X')!;
    const before = ev(x);
    expect(before.value(0.005)).toBeCloseTo(10, 12);
    actions.updateGenerator(a, (s) => void (s.timing.frequency = 100));
    const after = ev(x);
    expect(after).not.toBe(before);
    expect(after.value(0.0025)).toBeCloseTo(10, 12);
  });

  it('invert negates analog expressions and swaps logic levels', () => {
    actions.addSignal('sine');
    const x = actions.addDerived((p) => `${p} + 1`, 1, 'X')!;
    actions.invert(x);
    expect(exprToDisplay(st().project, d(x).expr)).toBe('-(Sine + 1)');
    actions.addSignal('triangle');
    const c = actions.addDerived((p, q) => `${p} > ${q}`, 2, 'C')!;
    actions.updateSignal(c, (s) => void (s.kind === 'derived' && ((s.logicHigh = 5), (s.logicLow = 0))));
    actions.invert(c);
    expect([d(c).logicHigh, d(c).logicLow]).toEqual([0, 5]);
  });

  it('derived signals are not moved by setDelay', () => {
    actions.addSignal('sine');
    const x = actions.addDerived((p) => p, 1, 'X')!;
    const before = st().project;
    actions.setDelay(x, 0.003);
    expect(st().project).toBe(before);
  });

  it('Acceptance Test 7 (complete): operation chain survives save and reload', () => {
    const a = actions.addSignal('sine');
    actions.addSignal('square');
    actions.select(a);
    actions.addDerived((x, y) => `${x} - ${y}`, 2, 'Difference');
    const abs = actions.addDerived((x) => `abs(${x})`, 1, 'Abs')!;
    actions.addSignal('triangle');
    actions.select(a);
    const cmp = actions.addDerived((x, y) => `${x} > ${y}`, 2, 'PWM')!;
    const text = serializeProject(st().project, actions.savedView());
    const { project, view } = parseProjectFile(text);
    actions.loadProject(project, view);
    expect(st().project.signals.map((s) => s.name)).toEqual(['Sine', 'Square', 'Difference', 'Abs', 'Triangle', 'PWM']);
    for (const id of [abs, cmp]) {
      for (const t of [0.0011, 0.0063, 0.0137]) expect(ev(id).value(t)).toBe(compiledFromText(text, id, t));
    }
  });
});

function compiledFromText(text: string, id: string, t: number): number {
  const { project } = parseProjectFile(text);
  return compiled(project.signals.find((s) => s.id === id)!, project).value(t);
}

describe('measurement cursors (M8)', () => {
  it('toggle places time cursors at 1/3 and 2/3 of the view, and hides them', () => {
    actions.addSignal('sine');
    actions.toggleTimeCursors();
    const [a, b] = st().view.cursors.t;
    expect(a).toBeCloseTo(0.04 / 3, 15);
    expect(b).toBeCloseTo(0.08 / 3, 15);
    actions.toggleTimeCursors();
    expect(st().view.cursors.t).toEqual([null, null]);
  });

  it('level cursors sit inside the target range; target defaults to the selection', () => {
    actions.addSignal('sine');
    const sq = actions.addSignal('square');
    actions.updateGenerator(sq, (s) => void (s.generator === 'square' && Object.assign(s.params, { high: 10, low: 0 })));
    expect(actions.measureTarget()?.id).toBe(sq);
    actions.toggleLevelCursors();
    expect(st().view.cursors.y).toEqual([2.5, 7.5]);
  });

  it('cursors are view state: not undoable, not dirty, but saved and restored', () => {
    actions.addSignal('sine');
    actions.markSaved();
    actions.setCursor('t', 0, 0.005);
    actions.setCursor('y', 1, 0.7);
    expect(isDirty(st())).toBe(false);
    expect(st().past).toHaveLength(1);
    const { project, view } = parseProjectFile(serializeProject(st().project, actions.savedView()));
    actions.newProject();
    actions.loadProject(project, view);
    expect(st().view.cursors.t).toEqual([0.005, null]);
    expect(st().view.cursors.y).toEqual([null, 0.7]);
  });

  it('files without cursors load with none', () => {
    actions.addSignal('sine');
    const text = serializeProject(st().project, actions.savedView());
    expect(text).not.toContain('"cursors"');
    const { view } = parseProjectFile(text);
    actions.loadProject(parseProjectFile(text).project, view);
    expect(st().view.cursors.t).toEqual([null, null]);
  });
});

describe('groups and figures (M11)', () => {
  it('addGroup moves the selected signal into a new named group; moveSignal reorders across groups', () => {
    const a = actions.addSignal('sine');
    const b = actions.addSignal('square');
    actions.select(b);
    const g = actions.addGroup();
    const groups = figureGroups(st().project);
    expect(groups.map((x) => [x.group.name, x.signals.map((s) => s.name)])).toEqual([
      ['Signals', ['Sine']],
      ['Group 1', ['Square']],
    ]);
    actions.moveSignal(a, g, 0); // Sine to the top of Group 1 (the default group becomes empty)
    expect(figureGroups(st().project).map((x) => x.signals.map((s) => s.name))).toEqual([[], ['Sine', 'Square']]);
    // New signals go into the selected signal's group.
    actions.select(a);
    actions.addSignal('triangle');
    expect(figureGroups(st().project)[1]!.signals.map((s) => s.name)).toEqual(['Sine', 'Square', 'Triangle']);
  });

  it('group show/hide and lock apply to all members; deleting a group keeps its signals', () => {
    actions.addSignal('sine');
    const b = actions.addSignal('square');
    actions.select(b);
    const g = actions.addGroup();
    actions.setGroupSignals(g, { visible: false, locked: true });
    expect(g_(b).style.visible).toBe(false);
    expect(g_(b).locked).toBe(true);
    actions.deleteGroup(g);
    expect(figureGroups(st().project)).toHaveLength(1);
    expect(orderedSignals(st().project).map((s) => s.id)).toContain(b);
  });

  it('shared groups become one stacked panel', async () => {
    const { panelsForGroups } = await import('../core/plot/layout');
    const ids = panelsForGroups(
      'stacked',
      [
        { id: 'g1', name: 'Phases', share: true, traces: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
        { id: 'g2', traces: [{ id: 'c', name: 'C' }] },
      ],
      {},
    ).map((p) => p.id);
    expect(ids).toEqual(['group-g1', 'stack-c']);
  });

  it('figures have their own signal selection, zoom and cursors; signals are shared', () => {
    const a = actions.addSignal('sine');
    const f1 = st().activeFigureId;
    actions.setXRange([0, 0.01]);
    actions.setCursor('t', 0, 0.002);
    const f2 = actions.addFigure();
    expect(st().activeFigureId).toBe(f2);
    expect(orderedSignals(st().project)).toHaveLength(0);
    expect(st().view.cursors.t).toEqual([null, null]);
    actions.addToFigure(a);
    actions.setXRange([0, 0.1]);
    actions.switchFigure(f1);
    expect(st().view.xRange).toEqual([0, 0.01]);
    expect(st().view.cursors.t).toEqual([0.002, null]);
    actions.switchFigure(f2);
    expect(st().view.xRange).toEqual([0, 0.1]);
    actions.removeFromFigure(a);
    expect(orderedSignals(st().project)).toHaveLength(0);
    expect(findSignal(st().project, a)).toBeDefined(); // still in the project
  });

  it('deleting a signal removes it from every figure; deleting a figure is undoable', () => {
    const a = actions.addSignal('sine');
    const f2 = actions.addFigure();
    actions.addToFigure(a);
    actions.deleteSignal(a);
    expect(st().project.figures.every((f) => f.panels.every((g) => g.traces.length === 0))).toBe(true);
    actions.undo();
    actions.deleteFigure(f2);
    expect(st().project.figures).toHaveLength(1);
    expect(st().activeFigureId).toBe(st().project.figures[0]!.id);
    actions.undo();
    expect(st().project.figures).toHaveLength(2);
  });

  it('duplicate figure copies groups and view; everything survives save and reopen', () => {
    const a = actions.addSignal('sine');
    actions.select(a);
    const g = actions.addGroup();
    actions.updateGroup(g, { share: true });
    actions.setXRange([0, 0.02]);
    const f2 = actions.duplicateFigure();
    expect(st().project.figures).toHaveLength(2);
    expect(figureGroups(st().project, f2).map((x) => x.group.name)).toEqual(['Signals', 'Group 1']);
    actions.setXRange([0, 0.005]);
    const text = serializeProject(st().project, actions.savedView());
    const { project, view } = parseProjectFile(text);
    actions.newProject();
    actions.loadProject(project, view);
    expect(st().activeFigureId).toBe(f2);
    expect(st().view.xRange).toEqual([0, 0.005]);
    expect(figureGroups(st().project).find((x) => x.group.name === 'Group 1')!.group.share).toBe(true);
    actions.switchFigure(st().project.figures[0]!.id);
    expect(st().view.xRange).toEqual([0, 0.02]);
  });
});

const g_ = (id: string) => findSignal(editor.getState().project, id)!;

describe('grid of figures', () => {
  it('links time axes per column or for all figures (grid view only)', () => {
    actions.addSignal('sine');
    const f1 = st().activeFigureId;
    const f2 = actions.addFigure();
    const f3 = actions.addFigure();
    actions.switchFigure(f1);
    actions.setGrid({ columns: 2, link: 'columns' });
    actions.setGridView(true);
    actions.setXRange([0, 0.007]);
    // 2 columns: f1 and f3 share column 0, f2 is in column 1.
    expect(st().views[f3]!.xRange).toEqual([0, 0.007]);
    expect(st().views[f2]?.xRange).not.toEqual([0, 0.007]);
    actions.setGrid({ link: 'all' });
    actions.setXRange([0, 0.003]);
    expect(st().views[f2]!.xRange).toEqual([0, 0.003]);
    actions.setGridView(false);
    actions.setXRange([0, 0.009]);
    expect(st().views[f2]!.xRange).toEqual([0, 0.003]); // no linking outside grid view
    const back = parseProjectFile(serializeProject(st().project)).project;
    expect(back.grid).toEqual({ columns: 2, link: 'all' });
  });

  it('composeScenes offsets items and prefixes clip ids', async () => {
    const { composeScenes } = await import('../core/plot/scene');
    const cell = {
      width: 100,
      height: 50,
      background: '#fff',
      fontFamily: 'Inter',
      clips: [{ id: 'clip-0', x: 10, y: 5, w: 80, h: 40 }],
      items: [{ type: 'path' as const, polylines: [[10, 5, 20, 15]], stroke: '#000', width: 1, dash: 'solid' as const, clipId: 'clip-0' }],
    };
    const s = composeScenes([{ scene: cell, x: 0, y: 0 }, { scene: cell, x: 100, y: 50 }], 200, 100, '#fff');
    expect(s.clips.map((c) => [c.id, c.x, c.y])).toEqual([['c0-clip-0', 10, 5], ['c1-clip-0', 110, 55]]);
    const p = s.items.filter((i) => i.type === 'path')[1]!;
    expect(p.type === 'path' && [p.clipId, p.polylines[0]]).toEqual(['c1-clip-0', [110, 55, 120, 65]]);
  });
});

describe('new figure from an existing one', () => {
  it('shares the same signals, or makes independent copies with remapped expressions', () => {
    actions.newProject();
    const a = actions.addSignal('sine');
    actions.addSignal('square');
    actions.select(a);
    actions.addDerived((x, y) => `${x} - ${y}`, 2, 'Difference');
    const f1 = st().activeFigureId;
    const src = st().project.figures.find((f) => f.id === f1)!;
    const ids = src.panels.flatMap((g) => g.traces.map((t) => t.signalId));
    expect(ids).toHaveLength(3);

    const shared = actions.addFigure({ figureId: f1, signals: 'share' });
    const fs = st().project.figures.find((f) => f.id === shared)!;
    expect(fs.panels.flatMap((g) => g.traces.map((t) => t.signalId))).toEqual(ids);
    expect(st().project.signals).toHaveLength(3);
    expect(fs.panels[0]!.id).not.toBe(src.panels[0]!.id);

    const copied = actions.addFigure({ figureId: f1, signals: 'copy' });
    const fc = st().project.figures.find((f) => f.id === copied)!;
    const cids = fc.panels.flatMap((g) => g.traces.map((t) => t.signalId));
    expect(cids).toHaveLength(3);
    expect(cids.some((i) => ids.includes(i))).toBe(false);
    expect(st().project.signals).toHaveLength(6);
    const diff = findSignal(st().project, cids[2]!)!;
    expect(diff.kind === 'derived' && exprToDisplay(st().project, diff.expr)).toBe('[Sine copy] - [Square copy]');
  });
});

describe('timing lanes', () => {
  const lanes = () => st().project.figures.find((f) => f.id === st().activeFigureId)!.lanes;

  it('sets, merges and removes a lane in the active figure, one undo step each', () => {
    const a = actions.addSignal('square');
    actions.setMode('stacked');
    actions.setLane(a, { display: 'logic' });
    actions.setLane(a, { arrows: 'rise', threshold: 0.2 });
    expect(lanes()).toEqual({ [a]: { display: 'logic', arrows: 'rise', threshold: 0.2 } });
    actions.setLane(a, { arrows: undefined });
    expect(lanes()).toEqual({ [a]: { display: 'logic', threshold: 0.2 } });
    actions.setLane(a, { display: 'analog' });
    expect(lanes()).toBeUndefined();
    actions.undo();
    expect(lanes()).toEqual({ [a]: { display: 'logic', threshold: 0.2 } });
    actions.setLane('nope', { display: 'logic' });
    expect(Object.keys(lanes()!)).toEqual([a]);
  });

  it('drops the lane when the signal leaves the figure or the project', () => {
    const a = actions.addSignal('square');
    const b = actions.addSignal('square');
    actions.setLane(a, { display: 'logic' });
    actions.setLane(b, { display: 'bus' });
    actions.removeFromFigure(a);
    expect(Object.keys(lanes()!)).toEqual([b]);
    actions.deleteSignal(b);
    expect(lanes()).toBeUndefined();
  });

  it('copies lanes with the figure, following the new ids of copied signals', () => {
    const a = actions.addSignal('square');
    actions.setMode('stacked');
    actions.setLane(a, { display: 'logic', arrows: 'fall' });
    const src = st().activeFigureId;
    actions.duplicateFigure();
    expect(lanes()).toEqual({ [a]: { display: 'logic', arrows: 'fall' } });
    actions.setLane(a, { display: 'analog' }); // per figure: the original keeps its lane
    expect(st().project.figures.find((f) => f.id === src)!.lanes).toEqual({ [a]: { display: 'logic', arrows: 'fall' } });
    actions.addFigure({ figureId: src, signals: 'copy' });
    const copy = orderedSignals(st().project)[0]!.id;
    expect(copy).not.toBe(a);
    expect(lanes()).toEqual({ [copy]: { display: 'logic', arrows: 'fall' } });
  });
});

describe('timing signals', () => {
  const t = (id: string) => findSignal(st().project, id) as TimingSignalDef;
  const lane = (id: string) => st().project.figures.find((f) => f.id === st().activeFigureId)!.lanes?.[id];
  const wave = (id: string) => formatWave(t(id), timingGrid(t(id)), lane(id)?.arrows);
  const make = (w: string, data = '') => {
    const id = actions.addTimingSignal(true);
    expect(actions.setWave(id, w)).toBeNull();
    if (data) expect(actions.setCellTexts(id, data)).toBeNull();
    return id;
  };

  it('starts as eight unknown cycles: 1 µs, that of the lane beside it, or about a tenth of the view', () => {
    const a = actions.addTimingSignal(true);
    expect(wave(a)!.wave).toBe('x.......');
    expect(t(a).end).toBe(8e-6);
    expect(st().project.figures[0]!.mode).toBe('stacked');
    expect(st().selectedId).toBe(a);
    actions.setXRange([0, 0.04]);
    expect(t(actions.addTimingSignal()).grid!.period).toBe(1e-6);
    actions.undo();
    actions.undo();
    actions.addSignal('sine');
    expect(t(actions.addTimingSignal()).grid!.period).toBe(0.002);
    actions.undo();
    actions.undo();
    expect(st().project.signals).toHaveLength(0);
    expect(st().project.figures[0]!.mode).toBe('overlay');
  });

  it('keeps an explicit "analog" entry, unlike the other kinds', () => {
    const a = make('01');
    actions.setLane(a, { display: 'analog' });
    expect(lane(a)).toEqual({ display: 'analog' });
    expect(parseProjectFile(serializeProject(st().project)).project).toEqual(st().project);
    actions.setLane(a, { display: 'logic' });
    expect(lane(a)).toEqual({ display: 'logic' });
  });

  it('writes the wave, its texts and the arrows of its clock', () => {
    const a = make('0=.3', 'D_{0} D_{1}');
    expect(wave(a)).toEqual({ wave: '0=.3', labels: ['D_{0}', 'D_{1}'] });
    actions.setWave(a, '0=3=');
    expect(wave(a)!.labels).toEqual(['D_{0}', 'D_{1}', '']);
    actions.setWave(a, 'P..p');
    const heads = () => t(a).segments.filter((s) => s.arrow).length;
    expect([heads(), lane(a)?.arrows]).toEqual([3, undefined]);
    expect(wave(a)!.wave).toBe('P..p');
    actions.setWave(a, 'p...');
    expect(heads()).toBe(0);
  });

  it('keeps the arrows of all edges while the typed wave has them, else takes the typed ones', () => {
    const a = make('p...');
    const typed = () => formatWave(t(a), timingGrid(t(a)), lane(a)?.arrows)!.wave;
    actions.setLane(a, { arrows: 'rise' });
    expect(typed()).toBe('P...');
    actions.setWave(a, 'P...0');
    expect([typed(), lane(a)?.arrows, t(a).segments.some((s) => s.arrow)]).toEqual(['P...0', 'rise', false]);
    actions.setWave(a, 'P..p0');
    expect([typed(), lane(a)?.arrows, t(a).segments.filter((s) => s.arrow).length]).toEqual(['P..p0', undefined, 3]);
  });

  it('"|" sets the gap marks of the lane; they follow the cycle period and go with the signal', () => {
    const a = make('0');
    const gaps = () => (st().project.figures[0]!.annotations ?? []).filter((x) => x.kind === 'gap').map((x) => Number((x.t0 * 1e6).toPrecision(9)));
    actions.setWave(a, '01.|.0|');
    expect(gaps()).toEqual([3.5, 6.5]);
    actions.updateAnnotation(st().project.figures[0]!.annotations![0]!.id, { t0: 3.2e-6, t1: 3.2e-6 });
    actions.setWave(a, '01||.0.');
    expect(gaps().sort()).toEqual([2.5, 3.2]);
    actions.setCyclePeriod(a, 2e-6);
    expect(gaps().sort()).toEqual([5, 6.4]);
    actions.deleteSignal(a);
    expect(gaps()).toEqual([]);
  });

  it('refuses a wave it cannot read and leaves the signal alone', () => {
    const a = make('01');
    const before = st().project;
    expect(actions.setWave(a, '0?')).toMatch(/character 2/);
    expect(actions.setSegments(a, [])).toMatch(/at least one/);
    expect(actions.setSegments(a, [{ t: 0, state: '0' }, { t: 0, state: '1' }])).toMatch(/same time/);
    expect(actions.setSegments(a, t(a).segments, 0)).toMatch(/before the end/);
    expect(actions.setCyclePeriod(a, 1e9)).toMatch(/Times must stay/);
    actions.updateSignal(a, (s) => void (s.locked = true));
    expect(actions.setWave(a, '10')).toMatch(/locked/);
    expect(t(a).segments).toEqual((before.signals[0] as TimingSignalDef).segments);
  });

  it('a drag of a transition is one undo step and stays between its neighbours', () => {
    const a = make('010');
    actions.setDelay(a, 1);
    for (const x of [1.0000012, 1.0000015, 5]) actions.moveTransition(a, 1, x, 'drag:1');
    expect(t(a).segments[1]!.t).toBeLessThan(2e-6);
    expect(t(a).segments[1]!.t).toBeGreaterThan(1.9e-6);
    actions.undo();
    expect(t(a).segments[1]!.t).toBe(1e-6);
    actions.moveTransition(a, 0, 1.0000005);
    expect(t(a).segments[0]!.t).toBe(0);
  });

  it('sets the state of a segment, joining equal neighbours', () => {
    const a = make('01=0', 'A');
    actions.setSegmentState(a, 1, '0');
    expect(wave(a)!.wave).toBe('0.=0');
    actions.setSegmentState(a, 1, 'z');
    expect(t(a).segments[1]).toEqual({ t: 2e-6, state: 'z' });
    actions.setSegmentState(a, 1, 'bus');
    actions.setSegmentLabel(a, 1, ' B ');
    expect(wave(a)).toEqual({ wave: '0.=0', labels: ['B'] });
    actions.setSegmentLabel(a, 1, '');
    expect(t(a).segments[1]).toEqual({ t: 2e-6, state: 'bus' });
  });

  it('stretches with the cycle period while it lies on the grid', () => {
    const a = make('01.0');
    actions.setCyclePeriod(a, 5e-7);
    expect(wave(a)!.wave).toBe('01.0');
    expect(t(a).end).toBe(2e-6);
    actions.moveTransition(a, 1, 0.6e-6);
    expect(wave(a)).toBeNull();
    actions.setCyclePeriod(a, 1e-6);
    expect(t(a).end).toBe(2e-6);
  });

  it('works in expressions, follows its delay, and can be duplicated, inverted and aligned', () => {
    const a = make('01.0');
    const b = make('0.1.');
    const and = actions.addDerived((x) => `and(${x}, #{${a}})`, 1, 'AND');
    const v = (id: string, x: number) => compiled(findSignal(st().project, id)!, st().project).value(x);
    expect([0.5e-6, 1.5e-6, 2.5e-6, 3.5e-6].map((x) => v(and!, x))).toEqual([0, 0, 1, 0]);
    actions.setDelay(b, -1e-6);
    expect(v(and!, 1.5e-6)).toBe(1);
    actions.invert(a);
    expect(v(a, 1.5e-6)).toBe(-1);
    actions.duplicate(a);
    expect(st().project.signals.filter((s) => s.kind === 'timing')).toHaveLength(3);
  });
});
