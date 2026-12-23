/** Edit the annotations of the active figure: text, signal (panel), colour, positions. */

import { annotationText, dimensionLabel } from '../../core/plot/annotations';
import { plainText } from '../../core/plot/mathtext';
import type { Annotation, Connector } from '../../core/model/project';
import { actions, findSignal, orderedSignals, useActiveFigure, useEditor } from '../../state/store';
import { editAnnotation, selectAnnotation, useAnnotate } from '../annotate';
import { NumberField } from '../fields/NumberField';
import { AnchorField } from './AnchorField';
import { Modal } from '../Modal';

const SHAPES: Array<[Connector, string]> = [
  ['-', 'straight'],
  ['~', 'curved'],
  ['-~', 'curved at the end'],
  ['~-', 'curved at the start'],
  ['-|', 'across, then down'],
  ['|-', 'down, then across'],
  ['-|-', 'across, down, across'],
];

const KIND_LABEL: Record<Annotation['kind'], string> = { text: 'Text', arrow: 'Arrow', 'dim-t': 'Δt dimension', 'dim-y': 'ΔV dimension', gap: 'Gap mark' };

export function AnnotationsDialog() {
  const editing = useAnnotate((s) => s.editing);
  return editing !== null ? <Dialog focus={editing} /> : null;
}

function Dialog({ focus }: { focus: string }) {
  const fig = useActiveFigure();
  const project = useEditor((s) => s.project);
  const list = fig.annotations ?? [];
  const sigs = orderedSignals(project, fig.id);
  const close = () => editAnnotation(null);
  return (
    <Modal title="Annotations" onClose={close} className="annotations-dialog" footer={<button className="primary" onClick={close}>Done</button>}>
      {list.length === 0 && <p className="hint-text">No annotations in this figure. Use the Annotations menu in the toolbar to add some.</p>}
      {list.length > 0 && <p className="hint-text">Tip: double-click an annotation in the plot to edit it here.</p>}
      <div className="ann-list">
        {list.map((a) => {
          const unit = (a.on && findSignal(project, a.on)?.unit) || '';
          const upd = (patch: Partial<Annotation>, key?: string) => actions.updateAnnotation(a.id, patch, key);
          return (
            <section key={a.id} className={`ann-item${a.id === focus ? ' focused' : ''}`} onMouseDown={() => selectAnnotation(a.id)}>
              <header>
                <strong>{KIND_LABEL[a.kind]}</strong>
                <span className="muted">{plainText(a.kind.startsWith('dim') ? dimensionLabel(a, unit) : annotationText(a))}</span>
                <button className="link-btn danger" onClick={() => actions.deleteAnnotation(a.id)}>
                  Delete
                </button>
              </header>
              {a.kind !== 'gap' && <div className="field">
                <label>{a.kind.startsWith('dim') ? 'Label' : 'Text'}</label>
                <input
                  defaultValue={a.text}
                  placeholder={a.kind.startsWith('dim') ? 'automatic (Δt = …)' : ''}
                  title="Supports math markup: v_{out}, \omega, ^\circ"
                  onBlur={(e) => e.target.value !== a.text && upd({ text: e.target.value })}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
              </div>}
              {(a.kind === 'arrow' || a.kind === 'dim-t') && (
                <button className="link-btn" onClick={() => upd({ text: a.text.trim() ? `${a.text} = {Δt}` : '{Δt}' })} disabled={a.text.includes('{Δt}')} title="{Δt} in the text shows the time between the ends">
                  Insert Δt
                </button>
              )}
              {a.kind === 'arrow' && (
                <div className="field-pair">
                  <div className="field">
                    <label>Line</label>
                    <select value={a.shape ?? ''} onChange={(e) => upd({ shape: (e.target.value || undefined) as Annotation['shape'] })} title="Connectors have their text in the middle">
                      <option value="">arrow</option>
                      {SHAPES.map(([v, text]) => (
                        <option key={v} value={v}>
                          {text}
                        </option>
                      ))}
                    </select>
                  </div>
                  {a.shape && (
                    <div className="field">
                      <label>Heads</label>
                      <select value={a.heads ?? 'end'} onChange={(e) => upd({ heads: e.target.value as Annotation['heads'] })}>
                        <option value="end">at the end</option>
                        <option value="start">at the start</option>
                        <option value="both">both</option>
                        <option value="none">none</option>
                      </select>
                    </div>
                  )}
                </div>
              )}
              {a.kind !== 'gap' && !(a.kind === 'arrow' && a.a0 && a.a1) && <div className="field">
                <label>Panel of</label>
                <select value={a.on ?? ''} onChange={(e) => upd({ on: e.target.value || null })} title="The annotation uses this signal's panel and vertical units">
                  <option value="">(first panel)</option>
                  {sigs.map((s) => (
                    <option key={s.id} value={s.id}>
                      {plainText(s.name)}
                    </option>
                  ))}
                </select>
              </div>}
              <div className="field">
                <label>Colour</label>
                <input type="color" value={a.color} onChange={(e) => upd({ color: e.target.value }, `ann-color-${a.id}`)} />
              </div>
              {a.kind !== 'gap' && <NumberField
                label="Text size ×"
                plain
                min={0.3}
                max={8}
                value={a.size ?? 1}
                onCommit={(v) => upd({ size: v }, `ann-size-${a.id}`)}
                title="Multiple of the figure's font size (1 = default)"
              />}
              {a.kind !== 'text' && (
                <NumberField
                  label="Line thickness ×"
                  plain
                  min={0.25}
                  max={10}
                  value={a.width ?? 1}
                  onCommit={(v) => upd({ width: v }, `ann-width-${a.id}`)}
                  title="Multiple of the default line thickness (1 = default)"
                />
              )}
              {a.kind !== 'gap' && <AnchorField a={a} end="a0" label={a.kind === 'arrow' || a.kind === 'dim-t' ? 'From edge of' : 'At edge of'} signals={sigs} onChange={(a0) => upd({ a0 })} />}
              {(a.kind === 'arrow' || a.kind === 'dim-t') && <AnchorField a={a} end="a1" label="To edge of" signals={sigs} onChange={(a1) => upd({ a1 })} />}
              <div className="field-pair">
                {!a.a0 && <NumberField label={a.kind === 'dim-t' ? 'From t' : 't'} unit="s" value={a.t0} onCommit={(v) => upd(a.kind === 'dim-y' || a.kind === 'text' || a.kind === 'gap' ? { t0: v, t1: v } : { t0: v })} />}
                {a.kind !== 'dim-t' && a.kind !== 'gap' && !(a.kind === 'arrow' && a.a0) && <NumberField label={a.kind === 'dim-y' ? 'From y' : 'y'} unit={unit} value={a.y0} onCommit={(v) => upd(a.kind === 'text' ? { y0: v, y1: v } : { y0: v })} />}
                {a.kind === 'dim-t' && <NumberField label="At y" unit={unit} value={a.y0} onCommit={(v) => upd({ y0: v, y1: v })} />}
              </div>
              {(a.kind === 'arrow' || a.kind === 'dim-t') && !a.a1 && (
                <div className="field-pair">
                  <NumberField label={a.kind === 'arrow' ? 'Head t' : 'To t'} unit="s" value={a.t1} onCommit={(v) => upd({ t1: v })} />
                  {a.kind === 'arrow' && <NumberField label="Head y" unit={unit} value={a.y1} onCommit={(v) => upd({ y1: v })} />}
                </div>
              )}
              {a.kind === 'dim-y' && <NumberField label="To y" unit={unit} value={a.y1} onCommit={(v) => upd({ y1: v })} />}
            </section>
          );
        })}
      </div>
    </Modal>
  );
}
