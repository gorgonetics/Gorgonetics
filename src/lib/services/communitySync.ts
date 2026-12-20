/**
 * Keep pets imported from the Community tab in step with the catalogue.
 *
 * An import copies the catalogue entry as it was then. Its owner can later
 * publish corrections (attributes from the game, a breed, a rename), and
 * without this the local copy would keep the old values for good: studies,
 * breeding plans and the roster would all go on reading them.
 *
 * The catalogue's latest values win for another player's pet. They are the
 * owner's to correct, and auto-share never publishes an importer's edits to
 * them (see `keepPublishedNames` and `CORRECTION_ONLY`), so a local edit to
 * one could only ever drift. Notes and tags are the importer's own and are
 * left alone.
 *
 * The catalogue is read in full (one read per metadata doc) at most once a
 * day, at startup, and whenever the study corpus refresh has just read it
 * anyway.
 */
import { get } from 'svelte/store';
import { isPlaceholderConfig } from '#lib/firebase.js';
import * as petService from '#lib/services/petService.js';
import { appState, pets } from '#lib/stores/pets.js';
import { settings, settingsActions } from '#lib/stores/settings.js';
import type { Pet, SharedPet } from '#lib/types/index.js';
import { ATTRIBUTE_KEYS, carriesReadings, dedupeLatest } from '#lib/utils/sharedPet.js';
import { communityLedger, fromCommunity } from './autoShare.js';
import { listPets } from './shareService.js';

/** Settings key: when the catalogue was last read for this, in epoch ms. */
export const COMMUNITY_SYNCED_AT = 'community.syncedAt';
/** How often startup reads the catalogue for this. */
export const COMMUNITY_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The whole catalogue, one resolved entry per content hash. */
async function readCatalogue(): Promise<Map<string, SharedPet>> {
  const docs: SharedPet[] = [];
  let cursor: unknown = null;
  do {
    const page = await listPets(cursor ? { after: cursor } : {});
    docs.push(...page.pets);
    cursor = page.pets.length > 0 ? page.cursor : null;
  } while (cursor);
  return new Map(dedupeLatest(docs).map((pet) => [pet.contentHash, pet]));
}

/**
 * The updates that bring a local copy in line with its catalogue entry, or
 * null when it already matches. Blank catalogue values carry no opinion,
 * and an entry with no published attributes leaves the local ones alone,
 * as an import does (`applyImportMetadata`).
 */
export function communityUpdates(local: Pet, shared: SharedPet): Record<string, unknown> | null {
  const updates: Record<string, unknown> = {};
  if (shared.name && shared.name !== local.name) updates.name = shared.name;
  if (shared.breed && shared.breed !== local.breed) updates.breed = shared.breed;
  if (shared.gender && shared.gender !== local.gender) updates.gender = shared.gender;
  if (shared.attributes) {
    const record = local as unknown as Record<string, unknown>;
    const attributes = shared.attributes;
    if (ATTRIBUTE_KEYS.some((k) => attributes[k] !== undefined && record[k] !== attributes[k])) {
      updates.attributes = attributes;
      updates.attributes_measured = carriesReadings(attributes);
    }
  }
  return Object.keys(updates).length > 0 ? updates : null;
}

/**
 * Bring every local Community pet in line with the catalogue. Pass the
 * catalogue when it has just been read (the study refresh does); otherwise
 * it is read here. Returns how many pets changed. Never rejects.
 */
export async function syncCommunityPets(catalogue?: Map<string, SharedPet>): Promise<number> {
  if (isPlaceholderConfig) return 0;
  try {
    const ledger = await communityLedger();
    const locals = get(pets).filter((p) => p.content_hash && !p.wild && fromCommunity(p, ledger));
    if (locals.length === 0) return 0;
    const entries = catalogue ?? (await readCatalogue());
    await settingsActions.update(COMMUNITY_SYNCED_AT, Date.now());
    let changed = 0;
    for (const local of locals) {
      const shared = entries.get(local.content_hash);
      const updates = shared ? communityUpdates(local, shared) : null;
      if (!updates) continue;
      // The service, not `appState.updatePet`: this is not the player's
      // edit, so it must not be re-shared.
      try {
        if (await petService.updatePet(local.id, updates)) changed++;
      } catch (err) {
        console.warn('community sync: a pet failed to update:', local.id, err);
      }
    }
    if (changed > 0) await appState.loadPets();
    return changed;
  } catch (err) {
    console.warn('community sync failed:', err);
    return 0;
  }
}

/** True when the last catalogue read for this is older than the interval. */
function syncDue(): boolean {
  const last = get(settings)[COMMUNITY_SYNCED_AT];
  return typeof last !== 'number' || Date.now() - last >= COMMUNITY_SYNC_INTERVAL_MS;
}

/**
 * Sync once the pet list has loaded, if the last sync is over a day old.
 * Startup loads can race, so this waits for the first non-empty list, as
 * `sweepAutoShareWhenPetsLoad` does. A player with no pets is not synced.
 */
export function syncCommunityPetsWhenPetsLoad(): void {
  let started = false;
  let unsubscribe: (() => void) | undefined;
  unsubscribe = pets.subscribe((list) => {
    if (started || list.length === 0) return;
    started = true;
    queueMicrotask(() => unsubscribe?.());
    if (syncDue()) void syncCommunityPets();
  });
  if (started) unsubscribe();
}
