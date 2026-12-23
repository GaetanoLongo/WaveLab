/** Right-click entries of a signal (shared by the plot and the signal list). */

import type { SignalDef, TimingSignalDef } from '../core/model/project';
import { laneSetting } from '../core/plot/lanes';
import { compiled } from '../state/compiled';
import { actions, activeFigure, editor } from '../state/store';
import type { MenuItem } from './ContextMenu';

/** How the signal is drawn in the current figure: timing lane or ordinary trace. */
function laneItems(s: SignalDef): MenuItem[] {
  const st = editor.getState();
  const fig = activeFigure(st.project);
  if (!fig.panels.some((g) => g.traces.some((t) => t.signalId === s.id))) return [];
  const signal = compiled(s, st.project);
  const now = laneSetting(fig, s.id, signal)?.display ?? 'analog';
  const steps = !!signal.piecewiseConstant;
  const items: MenuItem[] = ['separator'];
  if (s.kind === 'timing') {
    // Its segments say what is a level and what is a cell, so there is only one kind of lane.
    if (now !== 'analog') items.push({ label: 'Show as analog', title: 'Numeric values in this figure: X and Z are undefined', onClick: () => actions.setLane(s.id, { display: 'analog' }) });
    else items.push({ label: 'Show as timing lane', onClick: () => actions.setLane(s.id, { display: laneSetting({}, s.id, signal)!.display }) });
    items.push('separator');
    return items;
  }
  if (now !== 'logic') items.push({ label: 'Show as logic lane', title: 'Compact 0 / 1 row in this figure (stacked mode)', onClick: () => actions.setLane(s.id, { display: 'logic' }) });
  if (now !== 'bus')
    items.push({
      label: 'Show as bus lane',
      disabled: !steps,
      title: steps ? 'Row of cells with the values written in them, in this figure (stacked mode)' : 'Only for signals that are constant between steps',
      onClick: () => actions.setLane(s.id, { display: 'bus' }),
    });
  if (now !== 'analog') items.push({ label: 'Show as analog', onClick: () => actions.setLane(s.id, { display: 'analog' }) });
  items.push('separator');
  return items;
}

/** Entries for the segment of a timing signal under the pointer. */
export function segmentMenuItems(s: TimingSignalDef, segment: number, editText: () => void): MenuItem[] {
  const now = s.segments[segment]?.state;
  const items: MenuItem[] = [];
  if (now === 'bus') items.push({ label: 'Edit cell text… (double-click)', disabled: s.locked, onClick: editText });
  for (const [state, label] of [['0', 'Set to 0'], ['1', 'Set to 1'], ['x', 'Set to X (unknown)'], ['z', 'Set to Z (high impedance)'], ['bus', 'Set to bus cell']] as const) {
    if (state !== now) items.push({ label, disabled: s.locked, onClick: () => actions.setSegmentState(s.id, segment, state) });
  }
  if (now === '0' || now === '1') {
    const on = !!s.segments[segment]!.arrow;
    items.push({ label: on ? 'Remove the edge arrow' : 'Arrow on the starting edge', disabled: s.locked, onClick: () => actions.setSegmentArrow(s.id, segment, !on) });
  }
  items.push('separator');
  return items;
}

/** Entries that attach an annotation to edges of signals, or free it. */
export function attachItems(id: string): MenuItem[] {
  const st = editor.getState();
  const a = activeFigure(st.project).annotations?.find((x) => x.id === id);
  if (!a || a.kind === 'gap') return [];
  const [x0, x1] = st.view.xRange;
  const items: MenuItem[] = [];
  const two = a.kind === 'arrow' || a.kind === 'dim-t';
  if (!a.a0 || (two && !a.a1)) items.push({ label: two ? 'Attach ends to the nearest edges' : 'Attach to the nearest edge', title: 'It then moves with the edges', onClick: () => actions.attachAnnotation(id, (x1 - x0) / 50) });
  if (a.a0 || a.a1) items.push({ label: 'Detach from the edges', onClick: () => actions.updateAnnotation(id, { a0: undefined, a1: undefined }) });
  return items;
}

export function signalMenuItems(s: SignalDef, multiFigure: boolean, fit?: () => void, rename?: () => void): MenuItem[] {
  const items: MenuItem[] = [];
  if (rename) items.push({ label: 'Rename', disabled: s.locked, onClick: rename });
  if (fit) items.push({ label: 'Fit view to this signal', onClick: fit });
  items.push(
    { label: s.style.visible ? 'Hide' : 'Show', onClick: () => actions.toggleVisible(s.id) },
    { label: s.locked ? 'Unlock' : 'Lock', onClick: () => actions.toggleLock(s.id) },
    { label: 'Duplicate', onClick: () => actions.duplicate(s.id) },
    { label: 'Copy', onClick: () => actions.copy(s.id) },
  );
  items.push(...laneItems(s));
  if (multiFigure) items.push({ label: 'Remove from this figure', onClick: () => actions.removeFromFigure(s.id) });
  items.push('separator', { label: 'Delete from project', danger: true, onClick: () => actions.deleteSignal(s.id) });
  return items;
}
