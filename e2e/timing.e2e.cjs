// End-to-end checks of timing lanes: menu, properties, screen, exports, save and reopen.
// Run `npm run build && npx vite preview` first.
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = (c, m) => { if (!c) { console.log('FAIL:', m); process.exitCode = 1; } else console.log('ok  :', m); };

/** Texts of an exported PDF in the embedded font: start x and width in pt (from the font's own width table). */
function pdfTexts(buf) {
  const raw = buf.toString('latin1');
  const out = [];
  // /W [99 [571] 100 [600 610] …]: glyph widths in 1/1000 of the font size, one table per font.
  const tables = [...raw.matchAll(/\/W (\[(?:\s*\d+\s*\[[^\]]*\])+\s*\])/g)].map((m) => {
    const w = {};
    for (const g of m[1].matchAll(/(\d+)\s*\[([^\]]*)\]/g)) g[2].trim().split(/\s+/).forEach((v, i) => { w[+g[1] + i] = +v; });
    return w;
  });
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = m.index + m[0].length;
    let text;
    try { text = zlib.inflateSync(buf.subarray(start, raw.indexOf('endstream', start))).toString('latin1'); } catch { continue; }
    for (const bt of text.match(/BT[\s\S]*?ET/g) || []) {
      const size = +/ ([\d.]+) Tf/.exec(bt)[1];
      const tm = /([-\d. ]+) Tm/.exec(bt)?.[1].trim().split(/\s+/).map(Number);
      const hex = /<([0-9a-f]+)> Tj/i.exec(bt)?.[1];
      if (!tm || !hex) continue;
      const ids = hex.match(/.{4}/g).map((g) => parseInt(g, 16));
      const tab = tables.find((t) => ids.every((g) => t[g] !== undefined));
      if (tab) out.push({ x: tm[4], w: (ids.reduce((a, g) => a + tab[g], 0) / 1000) * size * tm[0], upright: tm[1] === 0 });
    }
  }
  return out;
}

(async () => {
  const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'wavelab-'));
  const url = process.env.WAVELAB_URL || 'http://localhost:4173/WaveLab/';
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1400, height: 950 }, acceptDownloads: true });
  await ctx.addInitScript(() => { delete window.showSaveFilePicker; delete window.showOpenFilePicker; });
  const p = await ctx.newPage();
  p.setDefaultTimeout(8000);
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  let answer; // typed into the next prompts
  let asked = '';
  p.on('dialog', (d) => { asked = d.message(); return d.accept(answer); });
  for (let i = 0; i < 20; i++) { try { await p.goto(url); break; } catch { await p.waitForTimeout(300); } }
  await p.evaluate(() => localStorage.clear()); await p.reload();

  const svgText = () => p.locator('.plot-svg text').evaluateAll((els) => els.map((e) => e.textContent));
  const row = (name) => p.locator('.signal-list .row', { hasText: name }).first();
  const menu = async (name, item) => { await row(name).click({ button: 'right' }); await p.locator('.context-menu button', { hasText: item }).click(); };
  const prop = (label) => p.locator('.properties .field', { has: p.locator('label', { hasText: new RegExp(`^${label}$`) }) }).locator('input, select').first();
  const D = '.protocol-dialog';

  // UART "Hi" next to an analog trace
  await p.click('.tool:has-text("UART / SPI / I²C")');
  await p.click(`${D} .seg button:has-text("UART")`);
  await p.locator(`${D} .field`, { has: p.locator('label', { hasText: /^Data$/ }) }).locator('input').first().fill('Hi');
  await p.click(`${D} button.primary`);
  await p.click('.tool:has-text("Sine")');
  await prop('Frequency').fill('1k'); await prop('Frequency').press('Enter'); // two rising edges in the view
  await p.click('button:has-text("Stacked")');
  const frames = () => p.locator('.plot-svg rect[stroke]').count();
  const before = await frames();
  await menu('TX', 'Show as logic lane');
  let t = await svgText();
  assert((await frames()) === before - 1, 'the lane has no axis frame, the analog panel keeps its own');
  assert(t.includes('TX') && !t.some((x) => /TX \(/.test(x)), 'lane name in the margin, without unit');
  assert(t.includes("0x48 'H'") && t.includes("0x69 'i'"), 'decoded bytes stay above the lane');

  // Bus lane only for stepped signals; formatted cells
  await row('Sine').click({ button: 'right' });
  assert(await p.locator('.context-menu button', { hasText: 'Show as bus lane' }).isDisabled(), 'bus lane is not offered for a sine');
  await p.keyboard.press('Escape');
  await menu('TX', 'Show as bus lane');
  await prop('Cell values').selectOption('si');
  t = await svgText();
  assert(t.includes('3.3 V') && t.includes('0 V'), 'bus cells show the values with their unit');
  assert((await p.locator('.plot-svg polygon').count()) > 5, 'bus cells drawn as polygons');
  await prop('Shown as').selectOption('logic');

  // Analog signal as a logic lane, clock arrows, threshold
  await menu('Sine', 'Show as logic lane');
  await prop('Edge arrows').selectOption('rise');
  await p.locator('.properties label.check', { hasText: 'Automatic threshold' }).click();
  assert(await prop('Threshold').isVisible(), 'a threshold can be set by hand');
  await p.screenshot({ path: path.join(out, 'timing-lanes.png') });

  // Overlay draws ordinary traces; stacked brings the lanes back
  await p.click('button:has-text("Overlay")');
  assert((await p.locator('.plot-svg polygon').count()) === 0 && (await frames()) >= 1, 'overlay mode draws ordinary traces');
  await p.click('button:has-text("Stacked")');

  // A click on the lane selects its signal; Shift+wheel does not disturb it
  await row('Sine').click();
  const lane = await p.locator('.plot-svg path[data-signal]').first().boundingBox();
  await p.mouse.click(lane.x + 100, lane.y + lane.height - 2); // TX is low here (start bit and first data bits)
  assert(/TX/.test(await p.locator('.signal-list .row.selected').innerText()), 'clicking a lane selects its signal');
  const pathOf = () => p.locator('.plot-svg path[data-signal]').first().getAttribute('d');
  const d0 = await pathOf();
  await p.keyboard.down('Shift'); await p.mouse.wheel(0, 300); await p.keyboard.up('Shift');
  await p.waitForTimeout(100);
  assert((await pathOf()) === d0, 'vertical zoom does not apply to a lane');

  // Exports carry the lanes
  const exportAs = async (label, name) => {
    await p.keyboard.press('Control+Shift+s');
    await p.click(`.export-dialog .fmt button:has-text("${label}")`);
    const [d] = await Promise.all([p.waitForEvent('download'), p.click('.export-dialog button.primary')]);
    const f = path.join(out, name); await d.saveAs(f);
    return fs.readFileSync(f);
  };
  const svg = (await exportAs('SVG', 'timing.svg')).toString();
  assert(/<polygon/.test(svg) && (svg.match(/<rect[^>]*stroke=/g) || []).length === 0 && svg.includes("0x48 'H'"), 'SVG export has the two lanes (arrows, no axis frames)');
  const pdf = await exportAs('PDF', 'timing.pdf');
  assert(pdf.slice(0, 5).toString() === '%PDF-' && pdf.length > 5000, 'PDF export');
  // Right-aligned labels: lane names and vertical tick labels must all end on the same vertical line.
  const texts = pdfTexts(pdf).filter((t) => t.upright);
  const names = await p.locator('.plot-svg text[text-anchor="end"]').count();
  const ends = texts.map((t) => t.x + t.w).sort((x, y) => x - y);
  const aligned = Math.max(...ends.map((e) => ends.filter((o) => Math.abs(o - e) < 0.1).length));
  assert(names >= 2 && aligned >= names, `PDF: the ${names} right-aligned labels end on one line (${aligned})`);
  const png = await exportAs('PNG', 'timing.png');
  assert(png.slice(1, 4).toString() === 'PNG', 'PNG export');
  const tex = (await exportAs('TikZ', 'timing.tex')).toString();
  assert((tex.match(/ytick=\\empty/g) || []).length === 2, 'TikZ export draws two lanes without vertical axis');

  // Save, reopen
  const [dl] = await Promise.all([p.waitForEvent('download'), p.keyboard.press('Control+s')]);
  const file = path.join(out, 'timing.wlab'); await dl.saveAs(file);
  const lanes = JSON.parse(fs.readFileSync(file, 'utf8')).project.figures[0].lanes;
  assert(Object.values(lanes).length === 2 && Object.values(lanes).some((l) => l.arrows === 'rise'), 'lanes are saved');
  const shown = await p.locator('.plot-svg').innerHTML();
  await p.click('button[aria-label="New project"]');
  const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click('button[aria-label^="Open project"]')]);
  await fc.setFiles(file);
  await p.waitForFunction(() => document.querySelectorAll('.signal-list .row').length === 2);
  const strip = (s) => s.replace(/p[a-zA-Z0-9]+-clip/g, 'clip').replace(/<path[^>]*opacity="0.18"[^>]*>(<\/path>)?/g, '');
  // The plot may be drawn once more after the list is filled (its size settles).
  const looksLike = async (html) => {
    for (let i = 0; i < 20; i++) {
      if (strip(await p.locator('.plot-svg').innerHTML()) === strip(html)) return true;
      await p.waitForTimeout(100);
    }
    return false;
  };
  assert(await looksLike(shown), 'the reopened project looks the same');

  // Back to an ordinary trace
  await menu('TX', 'Show as analog');
  t = await svgText();
  assert(t.some((x) => /TX \(V\)/.test(x)), '“Show as analog” brings the vertical axis back');

  // Timing signals: written as a wave, edited in the plot
  await p.click('button[aria-label="New project"]');
  await p.click('.tool:has-text("Timing lane")');
  assert(/Stacked/.test(asked) && (await svgText()).includes('Lane') && (await frames()) === 0, 'a timing lane in an overlay figure offers the stacked mode');
  const type = async (label, text) => { await prop(label).fill(text); await prop(label).press('Enter'); };
  await type('Name', 'DATA');
  await type('Wave', 'x.=.3.0z1.');
  await type('Data', 'D_{0} D_{1}');
  assert((await prop('Wave').inputValue()) === 'x.=.3.0z1.', 'the wave shorthand reads back as typed');
  await p.locator('button:has-text("Fit to signal")').click();
  const cells = () => p.locator('.plot-svg polygon').count();
  assert((await cells()) === 2 && (await svgText()).some((x) => /^D0$/.test(x)), 'two bus cells with their texts');
  assert((await p.locator('.plot-svg polygon[fill="#ffffb4"]').count()) === 1, 'the digit 3 colours its cell');
  await type('Wave', '0q');
  assert(/“q”/.test(await p.locator('body').innerText()), 'an unreadable wave is refused with the reason');
  await prop('Wave').press('Escape');

  // Pixel position of a cycle in the lane (10 cycles shown): from two known cell texts
  await type('Wave', 'x.=.3.0z1.');
  const text = async (s) => { const r = await p.locator('.plot-svg text', { hasText: s }).first().boundingBox(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const c0 = await text('D0'); const c1 = await text('D1'); // centres at cycles 3 and 5
  const px = (c) => c0.x + ((c - 3) * (c1.x - c0.x)) / 2;
  const y = c0.y;
  const drag = async (from, to, alt) => {
    await p.mouse.move(px(from), y); await p.mouse.down();
    if (alt) await p.keyboard.down('Alt');
    await p.mouse.move(px((from + to) / 2), y, { steps: 4 }); await p.mouse.move(px(to), y, { steps: 4 });
    await p.mouse.up(); if (alt) await p.keyboard.up('Alt');
  };
  await p.mouse.move(px(4), y);
  assert((await p.locator('.cursor-t').count()) > 0, 'the pointer shows that a transition can be moved');
  await drag(4, 5.04);
  assert((await prop('Wave').inputValue()) === 'x.=..30z1.', `a dragged transition snaps to the cycle grid (${await prop('Wave').inputValue()})`);
  await p.keyboard.press('Control+z');
  assert((await prop('Wave').inputValue()) === 'x.=.3.0z1.', 'one drag is one undo step');
  await drag(4, 4.43, true);
  assert((await prop('Wave').inputValue()) === '', 'with Alt it goes between the cycles, where there is no shorthand');
  await p.keyboard.press('Control+z');

  // Double-click: cell text. Right-click: state
  answer = 'ACK';
  await p.mouse.dblclick(px(5), y);
  assert((await svgText()).includes('ACK') && (await prop('Data').inputValue()) === 'D_{0} ACK', 'double-click on a cell edits its text');
  await p.mouse.click(px(7.5), y, { button: 'right' });
  await p.locator('.context-menu button', { hasText: 'Set to X' }).click();
  assert((await prop('Wave').inputValue()) === 'x.=.3.0x1.', 'right-click on a segment sets its state');
  await p.screenshot({ path: path.join(out, 'timing-signal.png') });

  // Table, save and reopen
  assert((await p.locator('table.segments tbody tr').count()) === 6, 'the table lists the segments');
  const widths = await p.locator('table.segments input').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  assert(Math.min(...widths) > 50, `the table fields are wide enough to read (${Math.min(...widths).toFixed(0)} px)`);
  await p.click('button[aria-label="Details of segment 2"]');
  await type('Value', '171');
  await p.screenshot({ path: path.join(out, 'timing-table.png') });
  const [ds] = await Promise.all([p.waitForEvent('download'), p.keyboard.press('Control+s')]);
  const tf = path.join(out, 'timing-signal.wlab'); await ds.saveAs(tf);
  const saved = JSON.parse(fs.readFileSync(tf, 'utf8'));
  assert(saved.schemaVersion === 1 && saved.project.signals[0].kind === 'timing' && saved.project.signals[0].segments[2].label === 'ACK' && saved.project.signals[0].segments[1].value === 171, 'timing signals are saved, schema version 1');
  const drawn = await p.locator('.plot-svg').innerHTML();
  await p.click('button[aria-label="New project"]');
  const [fc2] = await Promise.all([p.waitForEvent('filechooser'), p.click('button[aria-label^="Open project"]')]);
  await fc2.setFiles(tf);
  await p.waitForFunction(() => document.querySelectorAll('.signal-list .row').length === 1);
  assert(await looksLike(drawn), 'the reopened timing signal looks the same');
  await menu('DATA', 'Show as analog');
  assert((await cells()) === 0 && (await frames()) === 1, 'a timing signal can be shown as an ordinary trace');
  await menu('DATA', 'Show as timing lane');
  assert((await cells()) === 2, 'and back');

  // WaveJSON: import, cycle grid, gaps, single arrows, export
  const wj = (n) => fs.readFileSync(path.join(__dirname, '../docs/design/timing/wavejson', n + '.json'), 'utf8');
  const J = '.wavejson-dialog';
  await p.click('button[aria-label="New project"]');
  await p.click('.tool:has-text("Import WaveJSON")');
  await p.fill(`${J} textarea`, '{signal: [{name: "a", wave: "0?"}');
  assert(/not valid JSON/.test(await p.locator(`${J} .warn`).innerText()) && await p.locator(`${J} button.primary`).isDisabled(), 'broken WaveJSON is refused while typing');
  await p.fill(`${J} textarea`, '{signal: [{name: "ok", wave: "01"}, {name: "a", wave: "0?"}]}');
  await p.click(`${J} button.primary`);
  assert(/“a”: “\?”/.test(await p.locator(`${J} .warn`).innerText()) && (await p.locator('.signal-list .row').count()) === 0, 'a bad lane is named and nothing is imported');
  await p.fill(`${J} textarea`, wj('sram'));
  const per = p.locator(`${J} .field`, { hasText: 'Cycle period' }).locator('input');
  await per.fill('10n'); await per.press('Enter');
  await p.click(`${J} button.primary`);
  await p.waitForFunction(() => document.querySelectorAll('.signal-list .row').length === 6);
  t = await svgText();
  assert(['SRAM read', 'Master', 'Slave', 'A0', 'D0', 'CLK'].every((x) => t.includes(x)) && t.some((x) => x.includes('ns')), 'WaveJSON import: lanes, groups, caption and the chosen cycle period');
  const at = (s) => p.locator('.plot-svg text').evaluateAll((els, q) => els.filter((e) => e.textContent === q).map((e) => +e.getAttribute('x')), s);
  const threes = await at('3');
  assert(threes.length === 2 && Math.abs(threes[0] - threes[1]) > 10 && (await p.locator('.plot-svg [stroke-dasharray]').count()) >= 9, 'cycle numbers on the lines above and in the cycles below, dotted lines');
  const json = (await exportAs('WaveJSON', 'sram.json')).toString();
  assert(JSON.stringify(JSON.parse(json)) === JSON.stringify(JSON.parse(wj('sram'))), 'the exported WaveJSON is the imported one');
  await p.click('.tool:has-text("Import WaveJSON")');
  assert((await per.inputValue()) === '10 ns' && (await p.locator(`${J} select`).inputValue()) === '', 'the cycle period is remembered; a filled figure is not the default target');
  await p.fill(`${J} textarea`, wj('spi'));
  await p.click(`${J} button.primary`);
  await row('SCK').click();
  assert((await prop('Wave').inputValue()) === '0.10101010|10..', 'a gap mark shows in the wave');
  const marks = () => p.locator('.plot-svg polygon[fill="#ffffff"]').count();
  const m0 = await marks();
  await type('Wave', '0.10101010.H0..');
  assert((await marks()) === m0 - 1, 'and goes when it is taken out');
  assert((await p.locator('.plot-svg polygon').evaluateAll((els) => els.filter((e) => e.points.length === 3).length)) === 1, 'H puts one arrow on one edge');
  await type('Space above', '2');
  await p.click('button[aria-label^="Figure settings"]');
  await p.locator('.settings-dialog label.check', { hasText: 'Show a cycle grid' }).click();
  assert((await p.locator('.plot-svg [stroke-dasharray]').count()) === 0, 'the cycle grid can be switched off');
  await p.keyboard.press('Escape'); await p.keyboard.press('Control+z');
  await p.screenshot({ path: path.join(out, 'timing-wavejson.png') });
  const [dw] = await Promise.all([p.waitForEvent('download'), p.keyboard.press('Control+s')]);
  const wf = path.join(out, 'timing-wavejson.wlab'); await dw.saveAs(wf);
  const seen = await p.locator('.plot-svg').innerHTML();
  await p.click('button[aria-label="New project"]');
  const [fc3] = await Promise.all([p.waitForEvent('filechooser'), p.click('button[aria-label^="Open project"]')]);
  await fc3.setFiles(wf);
  await row('SCK').waitFor();
  assert(await looksLike(seen), 'gaps, arrows, empty rows and cycle grid are saved');

  // Annotations attached to edges
  const texts2 = async (s) => (await svgText()).filter((x) => x.includes(s));
  await p.click('button[aria-label="New project"]');
  await p.click('.tool:has-text("Import WaveJSON")');
  await p.fill(`${J} textarea`, wj('arcs'));
  await per.fill('10n'); await per.press('Enter');
  await p.click(`${J} button.primary`);
  await row('Q').waitFor();
  assert((await texts2('SU')).length === 1 && (await texts2('PD')).length === 1, 'connectors of a WaveJSON file are drawn with their texts');
  await p.click('button[aria-label="Annotations"]'); await p.click('.annotate-menu button:has-text("Edit annotations")');
  const items = p.locator('.annotations-dialog .ann-item');
  const val = (i, l) => items.nth(i).locator('.field', { has: p.locator(`label:text-is("${l}")`) }).locator('input, select');
  assert((await val(0, 'From edge of').inputValue()) !== '' && (await val(0, 't').count()) === 0, 'the dialog shows the edge an end is attached to');
  await items.nth(0).locator('button:has-text("Insert Δt")').click();
  assert((await texts2('10 ns')).length === 1, '{Δt} shows the time between the edges');
  await items.nth(0).locator('.field', { has: p.locator('label:text-is("No.")') }).nth(1).locator('input').fill('9');
  await p.keyboard.press('Enter');
  assert(/no such edge/.test(await items.nth(0).innerText()), 'an edge that does not exist is reported');
  await p.keyboard.press('Control+z');
  await p.click('.annotations-dialog button:has-text("Done")');
  await p.keyboard.press('Control+z');
  await row('D').click();
  await type('Wave', 'x.=.x..');
  await p.click('button[aria-label="Annotations"]'); await p.click('.annotate-menu button:has-text("Edit annotations")');
  assert(/At 40 ns/.test(await items.nth(1).innerText()), 'moving an edge moves the end attached to it');
  await val(1, 'To edge of').selectOption('');
  assert((await val(1, 'Head t').inputValue()) === '40 ns', 'a detached end stays where it was and can be typed');
  await p.screenshot({ path: path.join(out, 'timing-anchors.png') });
  await p.click('.annotations-dialog button:has-text("Done")');

  // Uncertainty window and transition time
  await p.click('button[aria-label="New project"]');
  await p.click('.tool:has-text("Import WaveJSON")');
  await p.fill(`${J} textarea`, '{signal: [{name: "CLK", wave: "p....", node: ".a"}, {name: "Q", wave: "0.1..", node: "..b"}, {name: "BUS", wave: "=.=..", data: "A B"}], edge: ["a~>b tPD"]}');
  await per.fill('10n'); await per.press('Enter');
  await p.click(`${J} button.primary`);
  await row('Q').click();
  const hatched = () => p.locator('.plot-svg path[stroke-opacity="0.7"]').count();
  assert((await hatched()) === 0, 'no hatching without a window');
  const openRow = async () => { const b = p.locator('button[aria-label="Details of segment 2"]'); if ((await b.getAttribute('aria-expanded')) !== 'true') await b.click(); };
  const more = (l) => p.locator('tr.details .field', { has: p.locator(`label:text-is("${l}")`) }).locator('input').last();
  await openRow();
  await more('Early').fill('4n'); await p.keyboard.press('Enter');
  await more('Late').fill('5n'); await p.keyboard.press('Enter');
  assert((await hatched()) === 1, 'early and late hatch the window of the transition');
  await type('Transition time', '2n');
  await row('BUS').click();
  await openRow();
  await more('Late').fill('8n'); await p.keyboard.press('Enter');
  await type('Transition time', '2n');
  assert((await hatched()) === 2, 'also between two bus cells');
  await p.screenshot({ path: path.join(out, 'timing-window.png') });
  for (const f of ['PNG', 'SVG', 'PDF', 'TikZ']) fs.writeFileSync(path.join(out, 'window.' + (f === 'TikZ' ? 'tex' : f.toLowerCase())), await exportAs(f, 'window.' + f));
  assert(/early|uncertain/i.test((await (async () => { await p.keyboard.press('Control+Shift+s'); await p.click('.export-dialog .fmt button:text-is("WaveJSON")'); const t = await p.locator('.export-dialog').innerText(); await p.keyboard.press('Escape'); return t; })())), 'WaveJSON export says that windows are left out');

  assert(errs.length === 0, `no page errors ${errs.join(' | ')}`);
  await b.close();
})();
