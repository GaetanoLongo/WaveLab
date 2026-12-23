/**
 * Application preferences (not part of the project document): snap settings, cycle period of WaveJSON imports.
 * Persisted per browser in localStorage when available.
 */

import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { DEFAULT_SNAP, type SnapSettings } from '../core/snap/snap';

const KEY = 'wavelab.snap.v1';
const CYCLE_KEY = 'wavelab.cycle.v1';
/** Cycle period (s) offered for a WaveJSON import until another one was used. */
const DEFAULT_CYCLE = 1e-6;

function load(): SnapSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SNAP, ...(JSON.parse(raw) as Partial<SnapSettings>) };
  } catch {
    /* storage unavailable: use defaults */
  }
  return { ...DEFAULT_SNAP };
}

function loadCycle(): number {
  try {
    const v = Number(localStorage.getItem(CYCLE_KEY));
    if (v > 0 && Number.isFinite(v)) return v;
  } catch {
    /* storage unavailable: use the default */
  }
  return DEFAULT_CYCLE;
}

export interface Settings {
  snap: SnapSettings;
  /** Cycle period (s) of the last WaveJSON import. */
  cyclePeriod: number;
}

export const settings = createStore<Settings>(() => ({ snap: load(), cyclePeriod: loadCycle() }));

export function updateCyclePeriod(cyclePeriod: number) {
  settings.setState({ cyclePeriod });
  try {
    localStorage.setItem(CYCLE_KEY, String(cyclePeriod));
  } catch {
    /* ignore */
  }
}

export function useSettings<T>(sel: (s: Settings) => T): T {
  return useStore(settings, sel);
}

export function updateSnap(patch: Partial<SnapSettings>) {
  const snap = { ...settings.getState().snap, ...patch };
  settings.setState({ snap });
  try {
    localStorage.setItem(KEY, JSON.stringify(snap));
  } catch {
    /* ignore */
  }
}
