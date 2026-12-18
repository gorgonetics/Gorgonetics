/**
 * The published gene impacts bundled with the app.
 *
 * Each release ships `assets/impacts/<species>.json`: effect sizes and breed
 * bases the maintainer's run solved from the whole community catalogue (see
 * `utils/publishedImpacts.ts` and docs/design/published-gene-impacts-v1.md).
 * This module reads them and says which still apply to this install's gene
 * table. `attributeMagnitudesFor` lays them under the player's own study, so
 * the breeding scorers have sizes from the first launch, with no catalogue
 * refresh.
 *
 * The player can turn them off (`study.usePublishedImpacts`), which puts
 * every scorer back on their own study alone.
 */

import { type Readable, writable } from 'svelte/store';
import { loadBundledResource } from '#lib/services/fileService.js';
import { getGeneEffectsCached } from '#lib/services/geneService.js';
import { getSetting } from '#lib/services/settingsService.js';
import { buildEffectSlots, type EffectSlot } from '#lib/utils/attributeStudy.js';
import { sha256Hex } from '#lib/utils/hash.js';
import {
  type ApplicablePublished,
  applicablePublished,
  type PublishedImpactsFile,
  parsePublishedImpacts,
} from '#lib/utils/publishedImpacts.js';

/** Setting: whether published values are used at all. On by default. */
export const USE_PUBLISHED_IMPACTS_KEY = 'study.usePublishedImpacts';

export interface BundledImpacts {
  file: PublishedImpactsFile;
  /** SHA-256 of the file's text: part of the study fingerprint. */
  hash: string;
}

/**
 * The bundled file per species. Read once per session: it only changes with
 * the app itself. A missing or unreadable file is remembered as `null`, so a
 * build without one asks once, not on every re-rank.
 */
const bundled = new Map<string, Promise<BundledImpacts | null>>();

async function readBundled(species: string): Promise<BundledImpacts | null> {
  let text: string;
  try {
    text = await loadBundledResource(`resources/assets/impacts/${species}.json`);
  } catch {
    // Not every build has a file for every species; that is not an error.
    return null;
  }
  const file = parsePublishedImpacts(text, species);
  if (!file) {
    console.warn(`published impacts: resources/assets/impacts/${species}.json is not a file this build can read`);
    return null;
  }
  return { file, hash: await sha256Hex(text) };
}

/** The bundled file for a species, whatever the setting says. */
export function bundledImpacts(species: string): Promise<BundledImpacts | null> {
  let entry = bundled.get(species);
  if (!entry) {
    entry = readBundled(species).catch(() => null);
    bundled.set(species, entry);
  }
  return entry;
}

/** Whether the player has published values switched on. */
export async function publishedImpactsEnabled(): Promise<boolean> {
  try {
    return (await getSetting<boolean>(USE_PUBLISHED_IMPACTS_KEY)) !== false;
  } catch {
    return true;
  }
}

let revision = 0;
const revisionStore = writable(0);

/**
 * Bumped when the setting is switched, so every cache keyed on the study's
 * inputs (`studyInputsKey`, the magnitude table) sees a new input.
 */
export function publishedImpactsRevision(): number {
  return revision;
}

/**
 * The same revision as a store, for views that stay mounted under the
 * Settings overlay: reading it in a `$derived` or `$effect` reloads them once
 * the switch has been written, so they never re-read the old setting.
 */
export const publishedImpactsChanges: Readable<number> = { subscribe: revisionStore.subscribe };

/** Record that the setting changed. `studyService.publishedImpactsToggled` is the caller. */
export function bumpPublishedImpactsRevision(): void {
  revision++;
  revisionStore.set(revision);
}

export interface PublishedForSpecies extends BundledImpacts {
  applicable: ApplicablePublished;
  /** The gene table's slots the file was matched against. */
  slots: EffectSlot[];
}

/**
 * The published values in force for a species: `null` when switched off or
 * when the build has no file. Matched against the gene table as it is now,
 * so an edit in the Genes tab retires the entries it invalidates.
 */
export async function publishedImpactsFor(species: string): Promise<PublishedForSpecies | null> {
  if (!(await publishedImpactsEnabled())) return null;
  const found = await bundledImpacts(species);
  if (!found) return null;
  const effects = await getGeneEffectsCached(species);
  const slots = buildEffectSlots(effects?.effects ?? {});
  return { ...found, applicable: applicablePublished(found.file, slots), slots };
}

/** Forget the bundled files. Tests only: the app's bundle cannot change under it. */
export function resetBundledImpactsForTests(): void {
  bundled.clear();
  revision = 0;
  revisionStore.set(0);
}
