/**
 * Which genomes have a stored look, for the "To do in game" queues, and the
 * capture run after each import (design `appearance-study-v1.md` §1a).
 */

import { type Writable, writable } from 'svelte/store';
import { captureFromSaves, observedHashes } from '#lib/services/appearanceService.js';
import type { MutationRecord } from '#lib/services/stableReadService.js';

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

const SHOT_KEY = 'appearance.screenshotOnRecord';

/** Whether "On screen now" also screenshots the game window. Remembered locally. */
export const screenshotOnRecord: Writable<boolean> = writable(
  typeof localStorage === 'undefined' ? true : localStorage.getItem(SHOT_KEY) !== 'false',
);
screenshotOnRecord.subscribe((v) => {
  if (typeof localStorage !== 'undefined') localStorage.setItem(SHOT_KEY, String(v));
});

/**
 * Screenshot the game window into the pet's gallery. Returns a line for the
 * player; never throws, so a failed screenshot does not block the look.
 */
export async function screenshotPet(petId: number): Promise<{ ok: boolean; text: string }> {
  try {
    const { captureGameScreenshot } = await import('#lib/services/imageService.js');
    const { window } = await captureGameScreenshot(petId);
    // Named when it is not the game's own title, so a wrong window (a browser
    // tab about the game, say) is noticed.
    const which = window.trim() === 'Project Gorgon' ? '' : ` (window: “${window}”)`;
    return { ok: true, text: `Screenshot added to the gallery${which}.` };
  } catch (err) {
    return { ok: false, text: `Screenshot failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Genes the game draws as mutated, per content hash, from Read stable with
 * the Genetics window open. A hash missing here was never read.
 */
export const mutations: Writable<Map<string, MutationRecord>> = writable(new Map());

export async function refreshMutations(): Promise<void> {
  try {
    const { loadMutations } = await import('#lib/services/stableReadService.js');
    mutations.set(await loadMutations());
  } catch (err) {
    console.warn('mutations: could not read', err);
  }
}
