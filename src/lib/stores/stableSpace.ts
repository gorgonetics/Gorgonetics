import { derived } from 'svelte/store';
import { parseStableSize, STABLE_SIZE_KEY, stableSpace as spaceOf } from '#lib/utils/stableSpace.js';
import { pets } from './pets.js';
import { settings } from './settings.js';

/** The room in the player's stable; null until they set its size. */
export const stableSpace = derived([settings, pets], ([$settings, $pets]) =>
  spaceOf(parseStableSize($settings[STABLE_SIZE_KEY]), $pets),
);
