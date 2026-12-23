import type { GeneratorSignalDef, TimingSignalDef } from '../model/project';
import { compileGenerator } from './generator';
import { compileTiming } from './timing';
import type { SignalEval } from './types';

/** Turn a generator or timing definition into an evaluable signal (derived ones: see state/compiled). */
export function compileSignal(def: GeneratorSignalDef | TimingSignalDef): SignalEval {
  return def.kind === 'timing' ? compileTiming(def) : compileGenerator(def);
}
