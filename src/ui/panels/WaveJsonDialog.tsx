/** Import a WaveJSON (WaveDrom) text as timing lanes. */

import { useMemo, useState } from 'react';
import { create } from 'zustand';
import { parseWaveJson } from '../../core/io/wavejson';
import { actions, editor, useEditor } from '../../state/store';
import { settings, updateCyclePeriod } from '../../state/settings';
import { NumberField } from '../fields/NumberField';
import { Modal } from '../Modal';

const useWaveJsonDialog = create<{ open: boolean }>(() => ({ open: false }));
export const openWaveJson = () => useWaveJsonDialog.setState({ open: true });
const close = () => useWaveJsonDialog.setState({ open: false });

export function WaveJsonDialog() {
  return useWaveJsonDialog((s) => s.open) ? <Dialog /> : null;
}

const EXAMPLE = `{ "signal": [
  { "name": "clk",  "wave": "p....." },
  { "name": "data", "wave": "x.34.x", "data": ["A", "B"] }
] }`;

function Dialog() {
  const figures = useEditor((s) => s.project.figures);
  const [text, setText] = useState('');
  const [period, setPeriod] = useState(settings.getState().cyclePeriod);
  // An empty figure is filled; otherwise the diagram gets its own.
  const [target, setTarget] = useState(() => {
    const st = editor.getState();
    const cur = st.project.figures.find((f) => f.id === st.activeFigureId);
    return cur && cur.panels.every((g) => g.traces.length === 0) ? cur.id : '';
  });
  const [refused, setRefused] = useState<string | null>(null);
  const doc = useMemo(() => (text.trim() ? parseWaveJson(text) : null), [text]);
  const lanes = doc && typeof doc !== 'string' ? doc.blocks.reduce((n, b) => n + b.rows.filter(Boolean).length, 0) : 0;
  const error = typeof doc === 'string' ? doc : refused;

  const run = () => {
    const err = actions.importWaveJson(text, period, target || null);
    if (err) return setRefused(err);
    updateCyclePeriod(period);
    close();
  };

  return (
    <Modal
      title="Import WaveJSON"
      onClose={close}
      className="wavejson-dialog"
      footer={
        <>
          <button onClick={close}>Cancel</button>
          <button className="primary" onClick={run} disabled={!lanes}>
            Import {lanes || ''} lane{lanes === 1 ? '' : 's'}
          </button>
        </>
      }
    >
      <textarea
        aria-label="WaveJSON text"
        rows={14}
        spellCheck={false}
        autoFocus
        placeholder={EXAMPLE}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setRefused(null);
        }}
      />
      {error && <p className="warn">{error}</p>}
      {doc && typeof doc !== 'string' && doc.notes.map((n) => <p key={n} className="hint-text">{n}</p>)}
      <NumberField
        label="Cycle period"
        title="Duration of one wave character: WaveJSON itself has no times"
        unit="s"
        positive
        value={period}
        onCommit={(v) => {
          setPeriod(v);
          setRefused(null);
        }}
      />
      <div className="field">
        <label>Into</label>
        <select aria-label="Target figure" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">New figure</option>
          {figures.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </div>
      <p className="hint-text">Paste a timing diagram written for WaveDrom. Each lane becomes a timing signal you can edit; its groups, gaps and cycle numbers are kept.</p>
    </Modal>
  );
}
