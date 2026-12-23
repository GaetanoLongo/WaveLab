/** Right-click entries of a signal (shared by the plot and the signal list). */

import type { SignalDef } from '../core/model/project';
import { compiled } from '../state/compiled';
import { actions, activeFigure, editor } from '../state/store';
import type { MenuItem } from './ContextMenu';

/** How the signal is drawn in the current figure: timing lane or ordinary trace. */
function laneItems(s: SignalDef): MenuItem[] {
  const st = editor.getState();
  const fig = activeFigure(st.project);
  if (!fig.panels.some((g) => g.traces.some((t) => t.signalId === s.id))) return [];
  const now = fig.lanes?.[s.id]?.display ?? 'analog';
  const steps = !!compiled(s, st.project).piecewiseConstant;
  const items: MenuItem[] = ['separator'];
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
