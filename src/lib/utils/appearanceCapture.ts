/**
 * Pure decisions of appearance capture (design `appearance-study-v1.md`
 * §1a, §1c): what to store from a save pairing, which logged look a manual
 * pair may take, and which stabled animals still need something done in
 * game. The I/O lives in `services/appearanceService.ts`.
 */

import { HORSE_BREEDS, type Pet } from '#lib/types/index.js';
import type { AnimalDescriptor, AppearancePair, AppearanceSpecies } from './appearanceLog.js';

export type ObservationStatus = 'inferred' | 'confirmed';
/** `community`: published with a shared pet's catalogue entry and imported with it. */
export type ObservationSource = 'save' | 'manual' | 'community';

/** One stored look of a genome, as `appearance_observations` holds it. */
export interface AppearanceObservation {
  content_hash: string;
  species: AppearanceSpecies;
  breed_code: string;
  params: Record<string, number>;
  descriptor_key: string;
  /** ISO UTC. */
  viewed_at: string;
  status: ObservationStatus;
  source: ObservationSource;
  gap_ms: number | null;
}

/** Longest time from the view to the "It's on screen" click. */
export const MANUAL_WINDOW_MS = 60_000;

/** The species the study reads looks for, or null for any other. */
export function appearanceSpecies(species: string): AppearanceSpecies | null {
  const s = species.toLowerCase();
  if (s === 'horse') return 'horse';
  if (s === 'beewasp' || s === 'bee' || s === 'wasp') return 'beewasp';
  return null;
}

/** The descriptor breed code a pet's look must carry: a horse's two letters, '' for anything else. */
export function expectedBreedCode(pet: Pick<Pet, 'species' | 'breed'>): string {
  if (appearanceSpecies(pet.species) !== 'horse' || !pet.breed) return '';
  return HORSE_BREEDS[pet.breed] ?? '';
}

export function observationKey(
  o: Pick<AppearanceObservation, 'content_hash' | 'descriptor_key' | 'viewed_at'>,
): string {
  return `${o.content_hash}|${o.descriptor_key}|${o.viewed_at}`;
}

export function toObservation(
  contentHash: string,
  d: AnimalDescriptor,
  status: ObservationStatus,
  source: ObservationSource,
  gapMs: number | null,
): AppearanceObservation {
  return {
    content_hash: contentHash,
    species: d.species,
    breed_code: d.breed,
    params: d.params,
    descriptor_key: d.key,
    viewed_at: new Date(d.at).toISOString(),
    status,
    source,
    gap_ms: gapMs,
  };
}

/**
 * Observations from save pairings: only `paired` results, each as inferred.
 * `hashOf` maps a saved file to its genome's content hash; a file with none
 * (not imported, or unreadable) is left out.
 */
export function observationsFromPairs(
  pairs: readonly AppearancePair[],
  hashOf: ReadonlyMap<string, string>,
): AppearanceObservation[] {
  const out: AppearanceObservation[] = [];
  for (const p of pairs) {
    const hash = hashOf.get(p.save.file);
    if (p.status !== 'paired' || !p.descriptor || !hash) continue;
    out.push(toObservation(hash, p.descriptor, 'inferred', 'save', p.gapMs));
  }
  return out;
}

export type ManualPick =
  | { kind: 'none'; reason: string }
  | { kind: 'one'; descriptor: AnimalDescriptor }
  | { kind: 'choose'; descriptors: AnimalDescriptor[] };

/**
 * Which recent look a manual pair for `pet` may take (§1c). Candidates are
 * the distinct looks of its species loaded in the window, newest first. A
 * horse's look must carry its breed; a look already stored for another
 * genome is someone else's. One left is taken; several are the player's to
 * choose between, since another player's animal may have loaded too.
 */
export function pickManual(
  pet: Pick<Pet, 'species' | 'breed' | 'content_hash'>,
  candidates: readonly AnimalDescriptor[],
  ownerOfKey: ReadonlyMap<string, string>,
): ManualPick {
  if (candidates.length === 0) {
    return {
      kind: 'none',
      reason: 'No look of this species was logged in the last minute. View it in the stable first.',
    };
  }
  const breed = expectedBreedCode(pet);
  const ofBreed = breed ? candidates.filter((d) => d.breed === breed) : [...candidates];
  if (ofBreed.length === 0) {
    return { kind: 'none', reason: `The looks logged in the last minute are not of breed ${breed}.` };
  }
  const free = ofBreed.filter((d) => {
    const owner = ownerOfKey.get(d.key);
    return !owner || owner === pet.content_hash;
  });
  if (free.length === 0) {
    return { kind: 'none', reason: 'The look logged in the last minute is already paired to another animal.' };
  }
  return free.length === 1 ? { kind: 'one', descriptor: free[0] } : { kind: 'choose', descriptors: free };
}

/**
 * The look of the animal open in the stable panel (Read stable): the last
 * one of its species logged. Opening an animal in the stable loads its
 * model, so the newest look is the one on screen, unless the player mounted
 * another animal since. That case is caught when the newest look is of
 * another breed, or is already stored for another genome.
 */
export function pickShownInStable(
  pet: Pick<Pet, 'species' | 'breed' | 'content_hash'>,
  candidates: readonly AnimalDescriptor[],
  ownerOfKey: ReadonlyMap<string, string>,
): ManualPick {
  const newest = candidates[0];
  if (!newest) {
    return { kind: 'none', reason: 'No look of this species was logged in the last minute.' };
  }
  const breed = expectedBreedCode(pet);
  if (breed && newest.breed !== breed) {
    return {
      kind: 'none',
      reason: `The last look logged is not of breed ${breed}. Mounted another animal since opening the stable? Select it again and read.`,
    };
  }
  const owner = ownerOfKey.get(newest.key);
  if (owner && owner !== pet.content_hash) {
    return {
      kind: 'none',
      reason: 'The last look logged is already recorded for another animal. Select this one again and read.',
    };
  }
  return { kind: 'one', descriptor: newest };
}

/** Stabled, captured animals of a studied species with no stored look: the "view it" queue. */
export function needsAppearance(pets: readonly Pet[], observed: ReadonlySet<string>): Pet[] {
  return pets.filter(
    (p) => p.stabled && !p.wild && appearanceSpecies(p.species) !== null && !observed.has(p.content_hash),
  );
}

/** Stabled, captured animals with no attribute readings: the "enter attributes" queue. */
export function needsAttributes(pets: readonly Pet[]): Pet[] {
  return pets.filter((p) => p.stabled && !p.wild && !p.attributes_measured);
}

/** Every stored sighting of one look (one descriptor key) of a genome. */
export interface LookSightings<T> {
  /** The row shown: the newest confirmed sighting, else the newest. */
  look: T;
  /** Row ids of every sighting, to remove the look as a whole. */
  ids: number[];
  confirmed: boolean;
  /** ISO UTC of the newest sighting. */
  lastSeen: string;
}

/**
 * Stored looks of one genome as the player should see them: one entry per
 * distinct look, however often it was seen. Every sighting stays stored (a
 * look seen again unchanged is the study's determinism check); this only
 * stops the same look being listed once per sighting. Newest first.
 */
export function groupSightings<
  T extends Pick<AppearanceObservation, 'descriptor_key' | 'viewed_at' | 'status'> & { id: number },
>(looks: readonly T[]): LookSightings<T>[] {
  const byKey = new Map<string, T[]>();
  for (const l of looks) {
    const list = byKey.get(l.descriptor_key);
    if (list) list.push(l);
    else byKey.set(l.descriptor_key, [l]);
  }
  const out: LookSightings<T>[] = [];
  for (const list of byKey.values()) {
    const newest = [...list].sort((a, b) => b.viewed_at.localeCompare(a.viewed_at));
    const confirmed = newest.find((l) => l.status === 'confirmed');
    out.push({
      look: confirmed ?? newest[0],
      ids: newest.map((l) => l.id),
      confirmed: confirmed !== undefined,
      lastSeen: newest[0].viewed_at,
    });
  }
  return out.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}
