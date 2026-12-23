/** Axis settings: visible time range (zoom to interval), titles, ticks, decimals, vertical ranges, log scale. */

import { useEffect, useRef } from 'react';
import { autoLogRange, panelsForGroups, resolveTheme, type AxisStyle, type FigureTitle } from '../../core/plot/layout';
import { activeLane } from '../../core/plot/lanes';
import { compiled } from '../../state/compiled';
import { niceTicks } from '../../core/plot/ticks';
import { autoYRange } from '../../core/plot/viewport';
import { actions, figureGroups, useActiveFigure, useEditor } from '../../state/store';
import { NumberField } from '../fields/NumberField';
import { MathLabel } from '../MathLabel';
import { Modal, useDialogs } from '../Modal';
import { TextField } from './PropertiesPanel';

const close = () => useDialogs.setState({ axes: null });

export function AxesDialog() {
  const focus = useDialogs((s) => s.axes);
  return focus !== null ? <Dialog focus={focus} /> : null;
}

function Dialog({ focus }: { focus: string }) {
  const project = useEditor((s) => s.project);
  const view = useEditor((s) => s.view);
  const fig = useActiveFigure();
  const ref = useRef<HTMLDivElement>(null);
  // Same panel ids as the renderer (overlay / shared groups / one panel per signal).
  const groups = figureGroups(project, fig.id).map(({ group, signals }) => ({
    id: group.id,
    name: group.name,
    share: group.share,
    traces: signals.filter((s) => s.style.visible).map((s) => ({ ...s, lane: activeLane(fig, s.id, compiled(s, project)) })),
  }));
  // Timing lanes have no vertical axis to set.
  const panels = panelsForGroups(fig.mode, groups, {}).filter((p) => !p.lane).map((p) => ({
    id: p.id,
    name: fig.mode === 'overlay' ? 'All signals (overlay)' : p.title || p.traces.map((t) => t.name).join(', '),
    sigs: p.traces,
  }));

  useEffect(() => {
    ref.current?.querySelector(`[data-axis="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  const [t0, t1] = view.xRange;
  return (
    <Modal title="Axes" onClose={close} className="axes-dialog" footer={<button className="primary" onClick={close}>Done</button>}>
      <div ref={ref} className="axes-body">
        <TitleSection title={fig.title} />
        <section data-axis="x" className={focus === 'x' ? 'focused' : ''}>
          <h3>Time axis</h3>
          <div className="field-pair">
            <NumberField label="From" unit="s" value={t0} max={t1} onCommit={(v) => v < t1 && actions.setXRange([v, t1])} title="Zoom to a time interval" />
            <NumberField label="To" unit="s" value={t1} min={t0} onCommit={(v) => v > t0 && actions.setXRange([t0, v])} />
          </div>
          <AxisFields axis="x" style={fig.axes?.x} autoTitle="Time (automatic unit)" span={[t0, t1]} />
        </section>

        {panels.length === 0 && <p className="hint-text">No visible signals.</p>}
        {panels.map((p) => {
          const r = view.yRanges[p.id] ?? null;
          const canLog = autoLogRange(p.sigs.map((s) => compiled(s, project)), view.xRange) !== null || (r !== null && r[0] > 0);
          const style = fig.axes?.y?.[p.id];
          const ySpan = r ?? autoYRange(p.sigs.map((s) => compiled(s, project)));
          return (
            <section key={p.id} data-axis={p.id} className={focus === p.id ? 'focused' : ''}>
              <h3>
                Vertical axis · <MathLabel text={p.name} />
              </h3>
              <label className="check">
                <input type="checkbox" checked={r === null} onChange={(e) => actions.setYRange(p.id, e.target.checked ? null : (r ?? [-1, 1]))} />
                Automatic range
              </label>
              {r !== null && (
                <div className="field-pair">
                  <NumberField label="Min" value={r[0]} max={r[1]} onCommit={(v) => v < r[1] && actions.setYRange(p.id, [v, r[1]])} />
                  <NumberField label="Max" value={r[1]} min={r[0]} onCommit={(v) => v > r[0] && actions.setYRange(p.id, [r[0], v])} />
                </div>
              )}
              <label className="check" title={canLog ? '' : 'Needs strictly positive values in the visible data'}>
                <input
                  type="checkbox"
                  checked={!!style?.log}
                  disabled={!canLog && !style?.log}
                  onChange={(e) => actions.setAxisStyle(p.id, { log: e.target.checked })}
                />
                Logarithmic scale
              </label>
              {style?.log && !canLog && <p className="warn">The data is not strictly positive here, so the axis stays linear.</p>}
              <TextField
                label="Plot title"
                value={style?.panelTitle ?? ''}
                allowEmpty
                title="Title centred above this plot. Empty = none. Supports V_{out}, \\omega"
                onCommit={(v) => actions.setAxisStyle(p.id, { panelTitle: v })}
              />
              <label className="check" title="Write the axis title above the plot's top-left corner instead of rotated by 90°">
                <input type="checkbox" checked={!!style?.yTitleHorizontal} onChange={(e) => actions.setAxisStyle(p.id, { yTitleHorizontal: e.target.checked })} />
                Horizontal axis title
              </label>
              <AxisFields axis={p.id} style={style} autoTitle="Signal name and unit" logScale={!!style?.log && canLog} span={ySpan} />
            </section>
          );
        })}
      </div>
    </Modal>
  );
}

function TitleSection({ title }: { title?: FigureTitle }) {
  const set = (patch: Partial<FigureTitle>, key?: string) => actions.setFigureTitle(patch, key);
  const theme = resolveTheme(useActiveFigure().stylePreset, useActiveFigure().style);
  return (
    <section data-axis="title">
      <h3>Figure title</h3>
      <TextField label="Text" value={title?.text ?? ''} allowEmpty title="Title above all plots. Empty = none. Supports V_{out}, \\omega" onCommit={(v) => set({ text: v })} />
      <div className="field">
        <label>Font</label>
        <select value={title?.font ?? 'sans'} onChange={(e) => set({ font: e.target.value as FigureTitle['font'] })}>
          <option value="sans">Sans-serif</option>
          <option value="serif">Serif</option>
          <option value="mono">Monospace</option>
        </select>
      </div>
      <NumberField
        label="Size"
        unit="px"
        plain
        min={6}
        max={120}
        value={title?.size ?? Math.round(theme.fontSize * 1.4 * 10) / 10}
        onCommit={(v) => set({ size: v })}
      />
      <div className="field-pair">
        <label className="check">
          <input type="checkbox" checked={!!title?.bold} onChange={(e) => set({ bold: e.target.checked })} />
          Bold
        </label>
        <label className="check">
          <input type="checkbox" checked={!!title?.italic} onChange={(e) => set({ italic: e.target.checked })} />
          Italic
        </label>
      </div>
      <div className="field">
        <label>Alignment</label>
        <select value={title?.align ?? 'center'} onChange={(e) => set({ align: e.target.value as 'left' | 'center' })}>
          <option value="center">Centred</option>
          <option value="left">Left</option>
        </select>
      </div>
    </section>
  );
}

function AxisFields({
  axis,
  style,
  autoTitle,
  logScale = false,
  span,
}: {
  axis: string;
  style?: AxisStyle;
  autoTitle: string;
  logScale?: boolean;
  /** Current axis range: seeds a fixed step with the automatic one, warns about too many ticks. */
  span: readonly [number, number];
}) {
  const set = (patch: AxisStyle) => actions.setAxisStyle(axis, patch);
  const autoStep = niceTicks(span[0], span[1], axis === 'x' ? 8 : 5).step || 1;
  const tooMany = !!style?.tickStep && (span[1] - span[0]) / style.tickStep > 500;
  return (
    <>
      <TextField label="Title" value={style?.title ?? ''} allowEmpty title={`Empty = automatic (${autoTitle}). Supports V_{out}, \\omega`} onCommit={(v) => set({ title: v })} />
      {!logScale && (
        <>
          <div className="field">
            <label>Tick step</label>
            <div className="field-inline">
              <label className="check">
                <input type="checkbox" checked={!style?.tickStep} onChange={(e) => set({ tickStep: e.target.checked ? null : autoStep })} />
                Auto
              </label>
            </div>
          </div>
          {style?.tickStep ? (
            <NumberField label="Step" unit={axis === 'x' ? 's' : ''} plain={axis !== 'x'} positive value={style.tickStep} onCommit={(v) => set({ tickStep: v })} />
          ) : null}
          {tooMany && <p className="warn">This step gives more than 500 ticks in the current range, so the automatic step is used.</p>}
          <div className="field">
            <label>Decimals</label>
            <select value={style?.decimals ?? 'auto'} onChange={(e) => set({ decimals: e.target.value === 'auto' ? null : Number(e.target.value) })}>
              <option value="auto">Automatic</option>
              {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
    </>
  );
}
