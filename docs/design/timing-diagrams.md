# Design note: digital timing diagrams in WaveLab

Status: **phases 1 and 2 implemented (see §11 and CONVENTIONS.md, "Timing lanes"); decisions of §10 settled with the product owner**. Written to prepare an implementation session.
Scope decided with the product owner: timing diagrams (documentation style: datasheets, specs) that can
share a time axis with WaveLab's analog signals. **Register / bitfield diagrams are out of scope.**

Confidence markers used below: **(verified)** = checked in this repository or by running the tool;
**(high)** / **(medium)** / **(low)** = from general knowledge, not checked here.

Reference material in this folder:

| Path | What |
|---|---|
| `timing/wavejson/*.json` | Five WaveJSON fixtures (states, SRAM read, setup/hold arcs, SPI with gap, valid/ready). Use them as importer test inputs. |
| `timing/reference/wavedrom_*.png` | The same five rendered by WaveDrom 3.11.1 (verified: rendered in the design session). Visual target for "aligned with the world". |
| `timing/reference/mix_*.svg` | Hand-drawn mockups of mixed analog + digital figures (ADC conversion, half-bridge PWM with dead time, power-up sequencing). Visual target for "doing better". Not WaveLab output. |

---

## 1. Terminology

- **Timing diagram** / **waveform diagram**: signals drawn as horizontal *lanes* over a common time axis.
- **Lane**: one row of a timing diagram: a name on the left, a compact waveform, no vertical axis.
- **Logic lane**: shows the states 0, 1, X (unknown, hatched), Z (high impedance, mid-line).
- **Bus lane**: a sequence of *cells* (hexagon outline: slanted ends, flat top and bottom), each with a value text.
- **Transition**: the slanted edge between two states.
- **WaveJSON**: WaveDrom's JSON text format (de facto standard for documentation diagrams).

## 2. Conventions we align with

| Topic | Convention | Source / confidence |
|---|---|---|
| Symbols | The classic datasheet "key to timing diagrams": steady line = steady; slanted = changes; hatched = don't care (inputs) / unknown (outputs); centre line = high impedance. | Motorola/TI/Philips-era datasheets (high). No formal standard found; JEDEC JESD100 may define symbols (low, unchecked). |
| States | Subset of IEEE 1164 (VHDL `std_logic`: `U X 0 1 Z W L H -`). We use `0 1 X Z` now, `L H` (weak) possibly later. Verilog uses `0 1 x z` (IEEE 1364). | high |
| Parameter names | t<sub>SU</sub>, t<sub>H</sub>, t<sub>PD</sub>, t<sub>PLH</sub>/t<sub>PHL</sub>, t<sub>W</sub>, t<sub>R</sub>/t<sub>F</sub>. Measured between reference levels (often 50 % of the supply, or V<sub>IH</sub>/V<sub>IL</sub>); rise/fall at 10–90 %. | high |
| Documentation format | WaveJSON (WaveDrom). Import and export. | high; rendering behaviour of the fixture characters verified with WaveDrom 3.11.1 |
| Simulator format | VCD (Value Change Dump, IEEE 1364 §18), produced by Icarus, Verilator, GHDL and commercial simulators, viewed in GTKWave. | high |
| LaTeX | `tikz-timing` package (de facto in papers). WaveLab already exports TikZ/pgfplots. | high |

## 3. Where WaveLab does better than WaveDrom

1. **Real time axis.** Lanes live in seconds next to analog signals. A clock-cycle grid is an optional overlay, not the only unit.
2. **Lanes from any signal.** Every existing piecewise-constant signal (bits, PWM gates, comparators, UART/SPI/I²C frames) can be *displayed* as a lane, with no new data.
3. **Bus values computed from data.** A numeric piecewise-constant signal (for example a sample-and-hold or quantised ADC output) shown as a bus lane gets its cell texts from its values (hex, decimal or SI).
4. **Edge-anchored dimensions.** Setup/hold/propagation arrows attach to edges and show the live Δt. Change the timing and the numbers follow.
5. **Uncertainty windows.** A transition may carry a min/max window, drawn as the datasheet "may change here" region. WaveDrom has no such feature (high).
6. **Labels that fit.** Bus text that does not fit its cell is shortened or hidden instead of overflowing (WaveDrom overflows: see the SPI reference image).

## 4. Two features, built in order

**A. Lane display (presentation only, chosen per figure).** In a given figure, any signal can be drawn as a logic or bus lane in stacked mode; the same signal can stay analog in another figure. No new signal kind. This alone already gives most of the mixed analog/digital figures.

**B. Timing signal (new signal kind `timing`).** Authored symbolic content that numbers cannot express: Z, X regions, bus cells with free text, uncertainty windows. Needed for documentation figures and for WaveJSON import.

### 4.1 Lane display: model

**Decided: stored per figure.** Add to `Figure` (`src/core/model/project.ts`), keyed by **signal id** (not panel id: a shared group panel holds several signals, and stacked panel ids are derived from signal ids anyway):

```ts
export interface LaneStyle {
  /** How the signal is drawn in this figure's stacked mode. */
  display: 'analog' | 'logic' | 'bus';
  /** Bus lanes: text of each constant run. */
  busFormat?: 'hex' | 'dec' | 'bin' | 'si';
  /** Logic lanes from analog signals: values ≥ threshold are 1. Absent: midpoint of the signal's range. */
  threshold?: number;
  /** Clock-style arrowheads on edges (WaveDrom P / N). */
  arrows?: 'rise' | 'fall';
}
// on Figure:
/** Lane presentation by signal id. Absent entry: 'analog', except timing signals (default lane, see below). */
lanes?: Record<string, LaneStyle>;
```

Housekeeping: entries whose signal is deleted or removed from the figure are dropped (store actions in `src/state/store.ts`, and on file read in `src/core/io/project-file.ts`, which should also ignore/repair unknown ids rather than refuse the file, in line with how it repairs names). Copying a figure copies its `lanes`.

Rules:
- `logic`: the value is compared with the threshold: 1 if above, 0 if below. NaN (undefined) is drawn as X (hatched).
- `bus`: each constant run between features (`kind === 'jump'`) is one cell. NaN runs are drawn as X cells. Only signals with `piecewiseConstant` qualify (the UI offers `bus` only for those).
- Clocks get optional edge arrows (WaveDrom `P`/`N`): `arrows` above.
- In **overlay** mode a lane-display signal is drawn as its ordinary trace (decided).

### 4.2 Timing signal: model

Third member of `SignalDef` (today `GeneratorSignalDef | DerivedSignalDef`, verified):

```ts
export type LogicState = '0' | '1' | 'x' | 'z';

export interface TimingSegment {
  /** Start time, LOCAL seconds (relative to timing.delay, like other generators' windows). Sorted, strictly increasing. */
  t: number;
  state: LogicState | 'bus';
  /** Bus cell text (label markup allowed, as in other labels). */
  label?: string;
  /** Bus cell numeric value, used by the numeric projection (absent = NaN). */
  value?: number;
  /** Bus cell fill: palette index or colour. */
  fill?: string;
  /** Transition INTO this segment may happen anywhere in [t − early, t + late] seconds. */
  early?: number;
  late?: number;
}

export interface TimingParams {
  segments: TimingSegment[];
  /** Local end time; after it the lane is undefined (drawn empty). */
  end: number;
  /** Numeric projection levels for 0 and 1. */
  low: number;
  high: number;
  /** Drawn transition width in seconds (0 = vertical edges). Visual only. */
  transition: number;
  /** Optional cycle grid this lane was authored on (import/export, editing in cycles). */
  grid?: { period: number; origin: number };
}

export type TimingSignalDef = SignalMeta & { kind: 'timing'; timing: { delay: number } } & TimingParams;
```

**Numeric projection** (so the existing engine, measurements, snapping and expressions keep working; contract in `src/core/signals/types.ts`):
- `0` → `low`, `1` → `high`, `x` and `z` → NaN, `bus` → `value` or NaN.
- `piecewiseConstant: true`; features are `jump`s at segment starts (left/right limits, NaN allowed). The engine already handles NaN as "undefined" (window `outside: 'undefined'`), but **check how NaN limits in features behave in `measure/edges.ts` and `snap/points.ts`** (not verified).
- Uncertainty windows and transition width are ignored by the projection (nominal `t`).
- Expressions can use a timing signal like any other (`#{id}`), so `and(#{cs}, #{clk})` works on the projection.

Default display of a timing signal in a figure with no `lanes` entry for it: `logic`, or `bus` if it has bus segments. An explicit entry (including `analog`) overrides it. Creating or importing timing signals into an overlay figure should offer to switch it to stacked mode.

## 5. Rendering

### 5.1 Scene primitives (`src/core/plot/scene.ts`, verified)

The scene has `rect`, `line`, `path` (stroked polylines, **no fill**) and `text`, and rect clips only. Lanes need:

- a **`poly`** item: closed polygon with optional `fill`, `stroke`, `width`, `clipId`. Used for bus cells and X regions.
- **hatching** for X: compute the hatch segments analytically, clipped to the polygon (bus cells are convex). Emit them as one `path`. Do this rather than an SVG `<pattern>`: PDF export goes through `svg2pdf.js` (verified in `src/ui/export/exporters.ts`). I don't know whether it renders patterns faithfully (low confidence). Analytic lines also export to TikZ unchanged.

Update: `svg.ts` (serializer), `composeScenes` (offsets for `poly`), `core/export/tikz.ts`.

**Correction (phase 1):** the TikZ export does not use the scene; it builds a pgfplots `groupplot` from the figure description. Decided with the product owner: keep that. A lane is a groupplot panel without axis lines, whose scene items (same code as the screen) are written in axis coordinates.

### 5.2 Layout (`src/core/plot/layout.ts`, verified)

- `computeLayout` gives every panel the same height. Add a per-panel weight or fixed height: lane panels get a fixed height of about `2.2 × fontSize`, and analog panels share the rest. On screen, the plot already has a minimum height per panel and scrolls.
- Lane panels have no vertical axis, no y ticks and no y grid. The signal name sits at the left, right-aligned in the margin where the y-axis title would be.
- The time axis, grid and cursors are shared with the analog panels as today.
- Group panels (`share`) with lanes: draw one lane per signal inside the group, stacked; the group name is a bracket on the left, like WaveDrom groups.
- Use the theme (`PlotTheme`) for colours and fonts. Bus fills come from a small palette that matches the WaveDrom look by default (pale yellow, orange, blue, green).

### 5.3 Lane drawing rules

- Levels: 1 at top inset, 0 at bottom inset, Z on the centre line.
- Transition width: `max(transition in px, 2 px)`, capped at 40 % of the shorter neighbouring segment.
- X: hatched cell (bus shape). Bus: cell outline with text centred. If the text does not fit, shorten it with "…"; below about 1.5 characters' width, hide it.
- Uncertainty window: both possible paths are drawn with the window hatched between them (datasheet style).
- Clock arrows: a small arrowhead on the chosen edges.
- Gap mark: two slanted parallel strokes across the lane (an annotation kind; see §7).

## 6. Editing UX

- **Properties panel** for a timing signal: a one-line **wave shorthand** field using WaveJSON's syntax (`01.x=..z`) plus a **data** field (cell texts), against a cycle period. It is the fastest way to type a lane, and it is the same syntax people know. Below that, a segment table (start, state, label, value, early, late) for exact times.
- **On the plot:** drag a transition to move it, snapping to other signals' edges (the snapping system already uses features). Double-click a bus cell to edit its text. Right-click a segment to set its state.
- **Toolbox:** "Timing lane" (empty lane) and "Import WaveJSON…" (paste dialog).
- Signal context menu (applies to the current figure only): "Show as logic lane / bus lane / analog".

## 7. Annotations anchored to edges

Today `Annotation` (verified) holds data coordinates `t0, y0, t1, y1`, kinds `text | arrow | dim-t | dim-y`. `dim-t` already labels itself with Δt when `text` is empty. That is exactly what live t<sub>SU</sub>/t<sub>H</sub> labels need.

Proposal:

```ts
interface EdgeRef { signal: string; dir: 'rise' | 'fall' | 'any'; index: number; at?: 'mid' | 'start' | 'end' }
// on Annotation:
a0?: EdgeRef; a1?: EdgeRef;     // when present, t0 / t1 are resolved from the edge; stored t0/t1 stay as a fallback
```

- `index` counts edges of that direction from the signal's start (deterministic, survives zoom). Trade-off: inserting an earlier edge shifts the anchor. The alternative, "nearest edge to the stored t", re-stores t after each resolve. Implementer's choice; document it in CONVENTIONS.md.
- `at` picks a point on a sloped transition: its middle (default, matching the 50 % convention), start or end.
- Label placeholder: `text` may contain `{Δt}`, replaced by the formatted value, so `t_{SU} = {Δt}` reads "t<sub>SU</sub> = 4.2 ns".
- New kind `gap` (two slanted strokes at t0 across the lane `on`). Visual only, no time compression.

## 8. Files and formats

### 8.1 `.wlab` project file (`src/core/io/project-file.ts`, verified)

- `readSignal` accepts `kind: 'timing'` with full validation, like the other kinds: sorted `t`, finite numbers within `MAX_TIME`/`MAX_ABS`, known states, label length.
- New fields are additive. **Decided: keep `SCHEMA_VERSION = 1`.** An older build that meets a timing signal fails with `kind "timing" is not supported by this version` (verified message), which is acceptable because the app is web-deployed. `readFigure` rebuilds each figure field by field (verified), so older builds silently drop `lanes` (harmless), **and the new code must read and validate `lanes` explicitly there, or it is lost on reopen**. Same for any new `Annotation` fields in `readAnnotation`-style code and for the timing signal in `readSignal`. Add a save → open round-trip test for each.
- Share links (`src/core/io/share.ts`) carry the project, so they need no change. Check the size of large VCD imports against any link-length limit (not checked).

### 8.2 WaveJSON import/export

Wave characters (high confidence; the ones in the fixtures are verified by rendering):

| Char | Meaning | Maps to |
|---|---|---|
| `0` `1` | low / high | segment `0` / `1` |
| `x` | unknown | `x` |
| `z` | high impedance | `z` |
| `=` `2`…`9` | bus cell (`2`…`9` choose a colour), text from `data` in order | `bus` + label (+ fill) |
| `.` | extend previous state | no new segment |
| `\|` | gap (extends like `.`, draws a gap mark) | extend + `gap` annotation |
| `p` `n` | clock, positive / negative, one period per char | expand into `1`/`0` half-period segments |
| `P` `N` | same with edge arrows | expand + lane `arrows` |
| `h` `l` | high / low (clock-style sharp edges) | `1` / `0` |
| `H` `L` | high / low with an arrow on the edge | `1` / `0` + arrow |
| `u` `d` | pull-up / pull-down (weak) | `1` / `0` for now (weak states later) (medium) |

Lane attributes: `name`, `wave`, `data` (array, or space-separated string), `node` (a char per period naming points for `edge`; `.` = none), `phase` (shift in periods, positive moves left), `period` (multiplier per char).

Top level:
- `signal`: array of lanes. A nested array whose first element is a string is a group; `{}` is an empty spacer lane.
- `edge`: strings `"a~>b label"`. Connectors: `-` straight, `~` curved, `-~`/`~-` mixed, `-|`/`|-`/`-|-` orthogonal. `<` and `>` are arrowheads.
- `head` / `foot`: `{ text, tick, tock, every }` (cycle numbers above or below).
- `config`: `{ hscale, skin }`. These are visual only and ignored on import.

Import dialog: paste text, set the **cycle period** (decided: default **1 µs**, editable by the user in the dialog; remember the last value used, e.g. in `src/state/settings.ts`) and the target figure. It creates one timing signal per lane, a group per WaveJSON group, anchored annotations from `edge` (plain arrows until §7 exists), and the cycle grid from `head`/`foot`.

Export: lossless only for timing signals whose segments lie on a cycle grid. Otherwise the times are rounded to the grid of the chosen period, with a visible warning. Analog lanes are skipped and listed in the warning.

To check the parser, install `wavedrom` as a **dev** dependency only if a golden comparison is needed. Write our own parser: the format is small. WaveDrom is MIT-licensed.

### 8.3 VCD import (later phase)

Tokens: `$timescale`, `$scope … $upscope`, `$var <type> <width> <id> <name> $end`, `$enddefinitions`, `#<time>`, scalar changes `0! 1! x! z!`, vectors `b1010 !`, reals `r1.5 !` (high). Mapping: 1-bit vars become logic timing signals; vectors become bus timing signals (label = value in the chosen format; `value` numeric when there are no x/z bits); reals become piecewise tables (`piecewise`, step). Let the user pick signals: VCDs can be huge, so respect `src/core/signals/budget.ts` and the import limits used by CSV import.

### 8.4 tikz-timing export (optional, last)

The current TikZ export (pgfplots) draws each lane from its scene items in axis coordinates (see the correction in §5.1), so it covers lanes from day one. A native `tikz-timing` export is a nice-to-have for people who edit diagrams in LaTeX.

## 9. Codebase map (where the work lands)

All paths verified to exist.

| Area | Files |
|---|---|
| Model | `src/core/model/project.ts`, `src/core/model/signal-defs.ts`, `src/core/model/defaults.ts`, `src/core/model/deps.ts` (timing signals have no dependencies) |
| Engine | `src/core/signals/compile.ts` (or a new `src/core/signals/timing.ts`), `src/core/signals/types.ts` (contract only) |
| Code that branches on signal kind (must learn `timing`) | `src/ui/App.tsx`, `src/ui/panels/PropertiesPanel.tsx`, `src/ui/panels/DerivedProperties.tsx`, `src/state/compiled.ts`, `src/state/fundamental.ts`, `src/state/store.ts`, `src/core/model/deps.ts`, `src/core/io/project-file.ts` (found with grep for `kind === 'generator' \| 'derived'`) |
| Scene and renderer | `src/core/plot/scene.ts`, `src/core/plot/svg.ts`, `src/core/plot/layout.ts` (`computeLayout`, `buildFigureInner`), `src/core/plot/annotations.ts`, `src/ui/plot/PlotView.tsx` |
| Export | `src/ui/export/exporters.ts` (PNG/SVG/PDF through the scene), `src/core/export/tikz.ts` |
| Files | `src/core/io/project-file.ts`, new `src/core/io/wavejson.ts`, later `src/core/io/vcd.ts` |
| Measurements / snapping | `src/core/measure/edges.ts`, `src/core/snap/points.ts` (NaN behaviour) |
| UI | `src/ui/panels/Toolbox.tsx`, `src/ui/signalMenu.ts`, a new `TimingProperties.tsx`, a new `WaveJsonDialog.tsx` |
| Docs | `docs/CONVENTIONS.md` (new section "Timing lanes"), `docs/features.md`, `README.md` table |
| Tests | unit tests beside each module (vitest), new `e2e/timing.e2e.cjs` added to the `e2e` script in `package.json` |

Existing digital features to reuse: `bits` generator (NRZ/RZ/Manchester), PRBS, protocol frames with decoded fields as annotations (`src/state/protocols.ts`), logic operators and comparators in expressions, edge measurements.

## 10. Decisions (settled with the product owner)

| # | Question | Decision |
|---|---|---|
| 1 | Where lane display is stored | **Per figure**: `Figure.lanes`, keyed by signal id (§4.1). |
| 2 | Lanes in overlay mode | **Drawn as ordinary traces.** |
| 3 | Look | **WaveLab theme colours with WaveDrom conventions** (hatching, hexagon cells, WaveDrom-like bus palette). |
| 4 | WaveJSON import cycle period | **1 µs default, editable** in the import dialog. |
| 5 | Schema version | **Stay at 1** (additive fields). |
| 6 | Edge anchors | **As proposed in §7** (index from signal start); document it in CONVENTIONS.md. |

## 11. Phases and acceptance criteria

Each phase ends with `npm run typecheck && npm test` green, and e2e for any UI phase.

| # | Phase | Done when |
|---|---|---|
| 1 ✓ | Scene `poly` item and analytic hatching; SVG, composeScenes and TikZ support | Unit tests: hatch segments stay inside a hexagon; SVG contains the polygon; PDF export of a test scene opens. |
| 2 ✓ | **Lane display** of existing signals (logic, bus with formatting, NaN as X, clock arrows), lane layout heights, name in margin | The UART "Hi" frame and a PWM gate set display as lanes next to an analog trace; export PNG/SVG/PDF/TikZ match the screen; `mix_pwm.svg` can be reproduced approximately. |
| 3 ✓ | **Timing signal kind**: model, numeric projection, file read/validate, store actions, properties panel with wave shorthand + segment table, drag transitions | Round-trip save/open; fuzz the shorthand parser; expressions on a timing signal work; CONVENTIONS.md section written. |
| 4 ✓ | **WaveJSON import/export**, cycle grid with tick/tock numbers, gap marks, groups | All five fixtures in `docs/design/timing/wavejson/` import and look like `reference/wavedrom_*.png` (side by side, by eye); export → import is identical for grid-aligned lanes. |
| 5 ✓ | Edge-anchored annotations, `{Δt}` labels, `edge` arcs from WaveJSON | `arcs.json` imports with t<sub>SU</sub>/t<sub>H</sub>/t<sub>PD</sub> attached; moving an edge updates the numbers. |
| 6 ✓ | Uncertainty windows, finite transition width in seconds | A t<sub>PD(min)</sub>…t<sub>PD(max)</sub> window renders on screen and in all exports. |
| 7 | VCD import | An Icarus/GHDL VCD with 1-bit and vector vars imports; large files respect the budget. |
| 8 | (optional) native tikz-timing export | — |

Phases 1–2 already deliver the "analog + digital in one figure" story without any new file format.

## 12. Assumptions and things not verified

- The WaveJSON semantics in §8.2 come from general knowledge. The characters used in the fixtures (`p P 0 1 x z = 3 4 5 6 . | h l`, groups, `node`/`edge`, `head`/`foot`, `phase`, `hscale`) were rendered with WaveDrom 3.11.1 and behaved as described. `u`/`d` and `period` were not exercised.
- ✓ The lanes of `states.json`, typed as timing signals, look like `reference/wavedrom_states.png` on screen, in PNG, PDF and compiled TikZ (phase 3, by eye). Right-aligned names in PDF, first too far right, are fixed (`e2e/timing.e2e.cjs` checks them). Difference: Z is entered with a straight edge, not a curve.
- ✓ All five fixtures, imported, look like their reference images on screen and in PNG, PDF and compiled TikZ (phase 4, by eye). Differences: transitions are centred on their time instead of beginning there, traces keep WaveLab's colours, and the time axis stays below the cycle numbers.
- ✓ `arcs.json` imports with t<sub>SU</sub>, t<sub>H</sub> and t<sub>PD</sub> attached and looks like `reference/wavedrom_arcs.png` on screen and in PNG, PDF and TikZ (phase 5, by eye). Differences: the letters of the points are not drawn, indices are set as such, and arrows are dark. The `~`, `~-`, `-|`, `|-` and `-|-` shapes follow WaveDrom from memory; only `-` and `-~` were compared with an image.
- ✓ Uncertainty windows and transition times, checked in PNG, SVG, PDF and compiled TikZ with a t<sub>PD(min)</sub>…t<sub>PD(max)</sub> window on a level and on a bus (phase 6, by eye). There is no reference image for them: WaveDrom does not have this.
- ✓ `phase` with `hscale`: in `reference/wavedrom_arcs.png` (phase −0.4, hscale 2) the lane is shifted by 0.2 of a drawn cycle, so the importer divides the phase by `hscale`. Measured on that one image only.
- `period` multiplies the length of a character, and `every` of `head`/`foot` keeps the numbers divisible by it: from memory of WaveDrom, not rendered.
- The cell colours of the digits 3 to 6 were read from the reference images. Those of 7, 8 and 9 come from memory and are not checked.
- Whether `svg2pdf.js` renders SVG `<pattern>`: still unknown, no longer needed. ✓ The analytic hatching and polygons were checked in PDF and in compiled TikZ (phase 1).
- ✓ How NaN feature limits behave (phase 2, unit tests in `lanes.test.ts`): snapping skips edges with an undefined side; edge measurements use only the defined stretches.
- JEDEC symbol standards: not checked.
- Effort estimate from the exploratory session: 1–3 weeks for phases 1–5 (rough; based on a partial read of the renderer).
