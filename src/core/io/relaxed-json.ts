/**
 * JSON as people write it by hand (and as the WaveDrom editor accepts it): keys without quotes, single quotes,
 * trailing commas and comments. It only reads data: nothing is evaluated.
 */

const MAX_DEPTH = 100;

export class RelaxedJsonError extends Error {}

export function parseRelaxedJson(src: string): unknown {
  let i = 0;
  const fail = (what: string): never => {
    const before = src.slice(0, i).split('\n');
    throw new RelaxedJsonError(`${what} (line ${before.length}, column ${before[before.length - 1]!.length + 1})`);
  };
  const skip = () => {
    for (;;) {
      while (i < src.length && /[\s\uFEFF]/.test(src[i]!)) i++;
      if (src.startsWith('//', i)) {
        const e = src.indexOf('\n', i);
        i = e < 0 ? src.length : e;
      } else if (src.startsWith('/*', i)) {
        const e = src.indexOf('*/', i + 2);
        if (e < 0) fail('A comment is not closed');
        i = e + 2;
      } else return;
    }
  };
  const text = (): string => {
    const quote = src[i++]!;
    let out = '';
    for (;;) {
      const ch = src[i];
      if (ch === undefined || ch === '\n') return fail('A text is not closed');
      i++;
      if (ch === quote) return out;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const e = src[i++];
      if (e === 'u') {
        const hex = /^[0-9a-fA-F]{4}/.exec(src.slice(i, i + 4))?.[0];
        if (!hex) return fail('\\u needs four hexadecimal digits');
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (e === undefined) return fail('A text is not closed');
      else out += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[e] ?? (e === '\n' ? '' : e);
    }
  };
  const word = () => {
    const w = /^[\p{L}\p{N}_$+\-.]+/u.exec(src.slice(i, i + 200))?.[0] ?? '';
    i += w.length;
    return w;
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail('Too many nested brackets');
    skip();
    const ch = src[i];
    if (ch === undefined) return fail('The text ends too early');
    if (ch === '"' || ch === "'") return text();
    if (ch === '[' || ch === '{') {
      const close = ch === '[' ? ']' : '}';
      const list: unknown[] = [];
      const entries: Array<[string, unknown]> = [];
      i++;
      for (;;) {
        skip();
        if (src[i] === close) {
          i++;
          return ch === '[' ? list : Object.fromEntries(entries);
        }
        if (ch === '[') list.push(value(depth + 1));
        else {
          const key = src[i] === '"' || src[i] === "'" ? text() : word();
          if (!key) fail('A name was expected');
          skip();
          if (src[i] !== ':') fail(`“:” was expected after “${key.slice(0, 40)}”`);
          i++;
          entries.push([key, value(depth + 1)]);
        }
        skip();
        if (src[i] === ',') i++;
        else if (src[i] !== close) fail(i >= src.length ? 'The text ends too early' : `“,” or “${close}” was expected`);
      }
    }
    const at = i;
    const w = word();
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (w === 'null') return null;
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(w)) return Number(w);
    i = at;
    return fail(w ? `“${w.slice(0, 40)}” needs quotes` : `“${ch}” was not expected`);
  };
  const v = value(0);
  skip();
  if (src[i] === ';') i++;
  skip();
  if (i < src.length) fail('There is more text after the end');
  return v;
}
