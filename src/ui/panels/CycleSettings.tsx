/** Cycle grid of the active figure (a section of the figure settings). */

import type { CycleLabels, FigureCycles } from '../../core/model/project';
import { defaultExportCycle } from '../../state/waveJson';
import { actions, editor, useActiveFigure } from '../../state/store';
import { NumberField } from '../fields/NumberField';
import { TextField } from './PropertiesPanel';

export function CycleSettings() {
  const fig = useActiveFigure();
  const c = fig.cycles;
  const set = (patch: Partial<FigureCycles>) => c && actions.setCycles({ ...c, ...patch });
  const start = (): FigureCycles => {
    const p = defaultExportCycle(editor.getState().project.signals, fig);
    return { period: p, origin: 0, head: { tick: 0 } };
  };
  return (
    <>
      <h3>Clock cycles</h3>
      <label className="check" title="Dotted lines at the clock cycles; in timing lanes they replace the lines of the time axis">
        <input type="checkbox" checked={!!c} onChange={(e) => actions.setCycles(e.target.checked ? start() : null)} />
        Show a cycle grid
      </label>
      {c && (
        <>
          <NumberField label="Cycle period" unit="s" positive value={c.period} onCommit={(v) => set({ period: v })} />
          <NumberField label="First cycle at" unit="s" value={c.origin} onCommit={(v) => set({ origin: v })} />
          <Labels title="Above" value={c.head} onChange={(head) => set({ head })} />
          <Labels title="Below" value={c.foot} onChange={(foot) => set({ foot })} />
        </>
      )}
    </>
  );
}

type Numbers = 'none' | 'tick' | 'tock' | 'both';

function Labels({ title, value, onChange }: { title: string; value: CycleLabels | undefined; onChange(v: CycleLabels | undefined): void }) {
  const v = value ?? {};
  const put = (patch: Partial<CycleLabels>) => {
    const next = Object.fromEntries(Object.entries({ ...v, ...patch }).filter(([, x]) => x !== undefined)) as CycleLabels;
    onChange(Object.keys(next).length ? next : undefined);
  };
  const now: Numbers = v.tick !== undefined ? (v.tock !== undefined ? 'both' : 'tick') : v.tock !== undefined ? 'tock' : 'none';
  const first = v.tick ?? v.tock ?? 0;
  const numbers = (kind: Numbers, n: number) =>
    put({ tick: kind === 'tick' || kind === 'both' ? n : undefined, tock: kind === 'tock' || kind === 'both' ? n : undefined, ...(kind === 'none' ? { every: undefined } : {}) });
  return (
    <>
      <TextField label={`${title}: text`} value={v.text ?? ''} allowEmpty title="Caption (math markup allowed)" onCommit={(x) => put({ text: x || undefined })} />
      <div className="field">
        <label>{title}: numbers</label>
        <select aria-label={`${title}: numbers`} value={now} onChange={(e) => numbers(e.target.value as Numbers, first)}>
          <option value="none">None</option>
          <option value="tick">On the cycle lines</option>
          <option value="tock">In the cycles</option>
          {now === 'both' && <option value="both">Both</option>}
        </select>
      </div>
      {now !== 'none' && <NumberField label={`${title}: first number`} plain value={first} onCommit={(n) => numbers(now, Math.round(n))} />}
    </>
  );
}
