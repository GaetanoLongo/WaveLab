import { describe, expect, it } from 'vitest';
import { parseRelaxedJson, RelaxedJsonError } from './relaxed-json';

describe('relaxed JSON', () => {
  it('reads strict JSON like JSON.parse', () => {
    for (const s of ['{"a":[1,-2.5e3,true,false,null,"x\\n\\u00e9\\"\\\\/"],"b":{}}', '[]', '"a"', ' 0 ', '{"__proto__":1}']) {
      expect(JSON.stringify(parseRelaxedJson(s))).toBe(JSON.stringify(JSON.parse(s)));
    }
  });

  it('reads what people type for WaveDrom', () => {
    expect(parseRelaxedJson("{ signal: [ {name: 'it''s'.length}, ] }".replace("'it''s'.length", "'it\\'s', wave: \"01\",") + '; // end')).toEqual({ signal: [{ name: "it's", wave: '01' }] });
    expect(parseRelaxedJson('/* a */ [1, .5, +2, // b\n 3,]')).toEqual([1, 0.5, 2, 3]);
  });

  it('says where it stopped', () => {
    for (const [s, msg] of [['{a:1', /too early \(line 1/], ['{a:\n b}', /“b” needs quotes \(line 2, column 2\)/], ['["x]', /not closed/], ['{a 1}', /“:” was expected/], ['[1 2]', /“,” or “]”/], ['1 2', /after the end/], ['', /too early/], ['[,]', /not expected/], ['alert(1)', /“alert” needs quotes/], ['['.repeat(5000), /nested/], ['/*', /comment/], ['"\\u12"', /hexadecimal/]] as const) {
      expect(() => parseRelaxedJson(s), s.slice(0, 20)).toThrow(RelaxedJsonError);
      expect(() => parseRelaxedJson(s), s.slice(0, 20)).toThrow(msg);
    }
  });
});
