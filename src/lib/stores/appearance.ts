/**
 * Which genomes have a stored look, for the "To do in game" queues, and the
 * capture run after each import (design `appearance-study-v1.md` §1a).
 */

import { type Writable, writable } from 'svelte/store';
import { captureFromSaves, observedHashes } from '#lib/services/appearanceService.js';

export const observed: Writable<Set<string>> = writable(new Set());

export async function refreshObserved(): Promise<void> {
  try {
    observed.set(await observedHashes());
  } catch (err) {
    console.warn('appearance: could not read observations', err);
  }
}

/**
 * Pair the gene files just saved with the looks viewed before them. Quiet on
 * failure: appearance capture must never get in the way of an import.
 */
export async function captureAfterImport(): Promise<void> {
  try {
    const result = await captureFromSaves();
    if ('error' in result) console.info('appearance capture skipped:', result.error);
  } catch (err) {
    console.warn('appearance capture failed', err);
  }
  await refreshObserved();
}
