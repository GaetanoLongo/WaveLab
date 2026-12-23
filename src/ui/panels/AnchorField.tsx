/** One end of an annotation: a free time, or the edge of a signal it is attached to. */

import { findEdge } from '../../core/plot/anchors';
import { plainText } from '../../core/plot/mathtext';
import type { Annotation, EdgeRef, SignalDef } from '../../core/model/project';
import { formatSI } from '../../core/units/si';
import { actions, anchorSource, useEditor } from '../../state/store';
import { NumberField } from '../fields/NumberField';

const DIRS: Array<[EdgeRef['dir'], string]> = [['rise', 'rising'], ['fall', 'falling'], ['any', 'any']];

export function AnchorField({ a, end, label, signals, onChange }: { a: Annotation; end: 'a0' | 'a1'; label: string; signals: SignalDef[]; onChange(ref: EdgeRef, key?: string): void }) {
  const project = useEditor((s) => s.project);
  const ref = a[end];
  const src = ref && anchorSource(project, ref.signal);
  const edge = src && findEdge(src.signal, ref, src.base);
  const t = end === 'a0' ? a.t0 : a.t1;
  // A signal can leave the figure and keep its annotation.
  const known = !ref || signals.some((s) => s.id === ref.signal);
  return (
    <>
      <div className="field">
        <label>{label}</label>
        <select value={ref?.signal ?? ''} onChange={(e) => actions.attachEnd(a.id, end, e.target.value || null)} title="Attach this end to the nearest edge of a signal: it then moves with the edge">
          <option value="">(not attached)</option>
          {ref && !known && <option value={ref.signal}>(signal of another figure)</option>}
          {signals.map((s) => (
            <option key={s.id} value={s.id}>
              {plainText(s.name)}
            </option>
          ))}
        </select>
      </div>
      {ref && ref.index !== null && (
        <>
          <div className="field-pair">
            <NumberField label="No." plain value={ref.index + 1} onCommit={(v) => onChange({ ...ref, index: Math.round(v) - 1 })} title="Counted from the start of the signal: 1 is its first edge of this direction" />
            <div className="field">
              <label>Edges</label>
              <select value={ref.dir} onChange={(e) => onChange({ ...ref, dir: e.target.value as EdgeRef['dir'] })} title="Which edges are counted">
                {DIRS.map(([v, text]) => (
                  <option key={v} value={v}>
                    {text}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label>Point</label>
            <select value={ref.at ?? 'mid'} onChange={(e) => onChange({ ...ref, at: e.target.value as EdgeRef['at'] })} title="Point of a sloped transition, or of the window it may fall in">
              <option value="mid">middle of the edge</option>
              <option value="start">start of the edge</option>
              <option value="end">end of the edge</option>
            </select>
          </div>
        </>
      )}
      {ref && (
        <p className={edge || ref.index === null ? 'hint-text' : 'hint-text warn'}>
          {edge ? `At ${formatSI(t, 's', 6)}.` : ref.index === null ? `No edge there: fixed at ${formatSI(t, 's', 6)}.` : `The signal has no such edge now: it stays at ${formatSI(t, 's', 6)}.`}
        </p>
      )}
    </>
  );
}
