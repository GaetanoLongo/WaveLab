/** Properties of a timing signal: wave shorthand, cell texts, cycle period and the table of segments. */

import { Fragment, useState } from 'react';
import { formatWave, gapCycles, joinData } from '../../core/io/wavejson';
import type { TimingSignalDef } from '../../core/model/project';
import type { TimingSegment } from '../../core/model/signal-defs';
import { laneSetting } from '../../core/plot/lanes';
import { withState } from '../../core/signals/timing';
import { parseSI } from '../../core/units/si';
import { compiled } from '../../state/compiled';
import { actions, editor, timingGrid, useActiveFigure, useEditor } from '../../state/store';
import { NumberField } from '../fields/NumberField';
import { GeneralGroup, Group, LaneParams, StyleParams, TextField, type UpdAny } from './PropertiesPanel';

/** A longer table is not listed (one row of inputs per segment freezes the page). */
const MAX_LISTED_SEGMENTS = 200;

/** Show a refusal in the status bar; true if there was none. */
const accepted = (error: string | null): boolean => {
  if (error) editor.setState({ notice: error });
  return !error;
};

export function TimingProperties({ sig }: { sig: TimingSignalDef }) {
  const project = useEditor((s) => s.project);
  const fig = useActiveFigure();
  const lane = laneSetting(fig, sig.id, compiled(sig, project));
  const updAny: UpdAny = (recipe, key) => actions.updateSignal(sig.id, recipe, key);
  const dis = sig.locked;
  const grid = timingGrid(sig);
  const short = formatWave(sig, grid, lane?.arrows, gapCycles(fig.annotations, sig, grid));
  const cells = sig.segments.filter((s) => s.state === 'bus');

  return (
    <section className="properties" aria-label="Properties">
      <h2>
        Properties <span className="kind">Timing lane</span>
      </h2>
      {dis && <p className="locked-note">Locked: unlock the signal in the list to edit it.</p>}
      <fieldset disabled={dis}>
        <GeneralGroup sig={sig} upd={updAny} />

        <Group title="Wave">
          <TextField
            label="Wave"
            value={short?.wave ?? ''}
            title="WaveJSON shorthand, one character per cycle: 0 1 x z, = or 2–9 bus cell (3–9 coloured), . same again, | same again with a gap mark, p n clock; P N H L: clock, 1 and 0 with an arrow on the edge"
            validate={(v) => accepted(actions.setWave(sig.id, v))}
            onCommit={() => {}}
          />
          <TextField
            label="Data"
            value={joinData(cells.map((s) => s.label ?? ''))}
            allowEmpty
            title="Texts of the bus cells in order, separated by spaces, or by commas if a text contains spaces. Math markup allowed: D_{0}"
            validate={(v) => accepted(actions.setCellTexts(sig.id, v))}
            onCommit={() => {}}
          />
          <NumberField
            label="Cycle period"
            title="Duration of one wave character. Changing it stretches the lane."
            unit="s"
            positive
            value={grid.period}
            disabled={dis}
            onCommit={(v) => accepted(actions.setCyclePeriod(sig.id, v))}
          />
          <p className="hint-text">
            {short
              ? 'One character per cycle: 0 1 x z, = for a bus cell (3–9 coloured), . to go on, p n for a clock.'
              : 'Some transitions lie between the cycles, so this lane has no shorthand. A wave typed here replaces it.'}
          </p>
        </Group>

        <SegmentTable sig={sig} disabled={dis} />

        <Group title="Timing and levels">
          <NumberField
            label="Start time"
            title="Position on the global timeline (drag the lane to move it)"
            unit="s"
            value={sig.timing.delay}
            disabled={dis}
            onCommit={(v) => actions.setDelay(sig.id, v)}
          />
          <NumberField label="Lane end" title="Relative to the start time; the lane is empty after it" unit="s" digits={9} value={sig.end} disabled={dis} onCommit={(v) => accepted(actions.setSegments(sig.id, sig.segments, v))} />
          <NumberField label="Transition time" title="How long a change of state takes, centred on its time. 0 draws it as steep as possible; the numeric values always step." unit="s" min={0} value={sig.transition} disabled={dis} onCommit={(v) => actions.updateTiming(sig.id, (s) => void (s.transition = v))} />
          <NumberField label="High level" title="Value of a 1 in expressions, measurements and overlay plots" unit={sig.unit} value={sig.high} disabled={dis} onCommit={(v) => actions.updateTiming(sig.id, (s) => void (s.high = v))} />
          <NumberField label="Low level" title="Value of a 0 in expressions, measurements and overlay plots" unit={sig.unit} value={sig.low} disabled={dis} onCommit={(v) => actions.updateTiming(sig.id, (s) => void (s.low = v))} />
        </Group>

        <StyleParams sig={sig} upd={updAny} disabled={dis} />
        <LaneParams sig={sig} />

        <div className="prop-actions">
          <button onClick={() => actions.invert(sig.id)} title="Mirror the numeric values around zero (y → −y); the drawn states stay">
            Invert
          </button>
          <button onClick={() => actions.fitSelected()} title="Zoom the time axis to this signal">
            Fit to signal
          </button>
        </div>
      </fieldset>
    </section>
  );
}

function SegmentTable({ sig, disabled }: { sig: TimingSignalDef; disabled: boolean }) {
  const { segments } = sig;
  /** Rows whose second line (value, early, late) is open. */
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const toggle = (i: number) => setOpen((s) => new Set(s.has(i) ? [...s].filter((x) => x !== i) : [...s, i]));
  const set = (next: TimingSegment[], end?: number) => accepted(actions.setSegments(sig.id, next, end));
  const change = (i: number, f: (s: TimingSegment) => TimingSegment) => set(segments.map((s, j) => (j === i ? f(s) : s)));
  /** The segment with an optional field set, or without it. */
  const having = <K extends 'label' | 'value' | 'early' | 'late'>(s: TimingSegment, k: K, v: TimingSegment[K]): TimingSegment => {
    const { [k]: _old, ...rest } = s;
    return { ...(rest as TimingSegment), ...(v !== undefined ? { [k]: v } : {}) };
  };

  if (segments.length > MAX_LISTED_SEGMENTS) {
    return (
      <Group title="Segments" defaultOpen={false}>
        <p className="hint-text">{segments.length.toLocaleString('en')} segments: too many to list. Edit the wave, or the lane in the plot.</p>
      </Group>
    );
  }
  return (
    <Group title="Segments">
      <table className="points segments">
        <thead>
          <tr>
            <th>Start</th>
            <th>State</th>
            <th>Text</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {segments.map((s, i) => (
            <Fragment key={i}>
              <tr>
                <td>
                  <NumberField label="" unit="s" digits={9} value={s.t} disabled={disabled} onCommit={(v) => change(i, (g) => ({ ...g, t: v }))} />
                </td>
                <td>
                  <select aria-label={`State of segment ${i + 1}`} value={s.state} onChange={(e) => change(i, (g) => withState(g, e.target.value as TimingSegment['state']))}>
                    <option value="0">0</option>
                    <option value="1">1</option>
                    <option value="x">X</option>
                    <option value="z">Z</option>
                    <option value="bus">Bus</option>
                  </select>
                </td>
                <td>{s.state === 'bus' && <TextField label="" value={s.label ?? ''} allowEmpty onCommit={(v) => actions.setSegmentLabel(sig.id, i, v)} />}</td>
                <td>
                  <button className="icon" aria-label={`Details of segment ${i + 1}`} aria-expanded={open.has(i)} title="Edge arrow or value, and uncertainty" onClick={() => toggle(i)}>
                    {open.has(i) ? '▴' : '▾'}
                  </button>
                  <button className="icon" aria-label={`Remove segment ${i + 1}`} disabled={disabled || segments.length <= 1} onClick={() => set(segments.filter((_, j) => j !== i))}>
                    ✕
                  </button>
                </td>
              </tr>
              {open.has(i) && (
                <tr className="details">
                  <td colSpan={4}>
                    <div>
                      {(s.state === '0' || s.state === '1') && (
                        <label className="check" title="Arrowhead on the edge that starts this segment">
                          <input type="checkbox" checked={!!s.arrow} onChange={(e) => actions.setSegmentArrow(sig.id, i, e.target.checked)} />
                          Edge arrow
                        </label>
                      )}
                      {s.state === 'bus' && (
                        <TextField
                          label="Value"
                          title="Number used in expressions and measurements (empty = undefined)"
                          value={s.value === undefined ? '' : String(s.value)}
                          allowEmpty
                          validate={(v) => !v || accepted(Math.abs(parseSI(v)?.value ?? NaN) <= 1e15 ? null : 'The value must be a number within ±1e15.')}
                          onCommit={(v) => change(i, (g) => having(g, 'value', v ? parseSI(v)!.value : undefined))}
                        />
                      )}
                      <NumberField label="Early" title="The transition into this segment may come this much earlier: the time in between is hatched" unit="s" min={0} value={s.early ?? 0} disabled={disabled} onCommit={(v) => change(i, (g) => having(g, 'early', v || undefined))} />
                      <NumberField label="Late" title="The transition into this segment may come this much later: the time in between is hatched" unit="s" min={0} value={s.late ?? 0} disabled={disabled} onCommit={(v) => change(i, (g) => having(g, 'late', v || undefined))} />
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      <button
        disabled={disabled}
        onClick={() => {
          const last = segments[segments.length - 1]!;
          set([...segments, { t: sig.end, state: last.state === '0' ? '1' : '0' }], Number((sig.end + timingGrid(sig).period).toPrecision(15)));
        }}
      >
        + Add segment
      </button>
      <p className="hint-text">Times are relative to the start time. A segment lasts until the next one starts.</p>
    </Group>
  );
}
