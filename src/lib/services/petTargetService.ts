/**
 * What the saved target genomes (issue #674) say about the pets of a roster,
 * and the other way round: a pet's genome as the start of a new target.
 */

import type { Gender, Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  buildGuide,
  type GuideOptions,
  type PlanPlace,
  planPlaces,
  type Release,
  type Role,
  releaseCost,
  suggestReleases,
  weighStable,
} from '#lib/utils/breedingGuide.js';
import { type Allele, parseBreedLockWeight } from '#lib/utils/geneticQuality.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
import { animalProgress, type Targets, targetFromPet } from '#lib/utils/targetGenome.js';
import { getAllAttributeNames, normalizeSpecies } from './configService.js';
import { getParsedGenesCached, type ParsedGeneRecord } from './geneService.js';
import { scoreStable } from './geneticQualityService.js';
import { attributeMagnitudesFor } from './studyService.js';
import { getActiveTargetGenome } from './targetGenomeService.js';

export interface RosterTarget {
  species: string;
  name: string;
  /** The target's genes that the gene table still has. */
  wanted: Targets;
  genes: Readonly<Record<string, ParsedGeneRecord>>;
}

/** How far one pet is from the target, in genes. */
export interface PetTargetProgress {
  total: number;
  /** Two copies. */
  done: number;
  one: number;
  none: number;
  /** Not shown in the pet's genome, so neither done nor to go. */
  hidden: number;
}

/** The active target of each species that has one with genes in it. */
export async function loadActiveTargets(species: readonly string[]): Promise<Map<string, RosterTarget>> {
  const targets = await Promise.all(
    species.map(async (key): Promise<RosterTarget | null> => {
      const target = await getActiveTargetGenome(key);
      if (!target) return null;
      const genes = await getParsedGenesCached(key);
      const wanted = new Map([...target.genes].filter(([gene]) => genes[gene]));
      return wanted.size > 0 ? { species: key, name: target.name, wanted, genes } : null;
    }),
  );
  return new Map(targets.filter((t) => t !== null).map((t) => [t.species, t]));
}

/** Progress of each pet that has a saved genome, and the genomes of the stabled ones. */
export async function loadTargetProgress(
  pets: readonly Pet[],
  targets: ReadonlyMap<string, RosterTarget>,
): Promise<{ progress: Map<number, PetTargetProgress>; stabled: Map<number, PetLoci> }> {
  const aimed = pets.filter((p) => targets.has(normalizeSpecies(p.species)));
  const loci = await loadAllPetLoci(aimed.map((p) => p.id));
  const progress = new Map<number, PetTargetProgress>();
  const stabled = new Map<number, PetLoci>();
  for (const pet of aimed) {
    const genome = loci.get(pet.id);
    const target = targets.get(normalizeSpecies(pet.species));
    if (!genome || !target) continue;
    const { onTarget, carrier, blocked, hidden } = animalProgress(genome, target.wanted);
    progress.set(pet.id, { total: target.wanted.size, done: onTarget, one: carrier, none: blocked.length, hidden });
    if (pet.stabled) stabled.set(pet.id, genome);
  }
  return { progress, stabled };
}

/** What the release of a pet costs the target. All empty when it costs nothing. */
export interface TargetCost {
  /** Target genes that no pet that stays has. */
  lost: string[];
  /** Genes under way whose introduction starts again, because no other carrier stays. */
  restarts: string[];
  /** It is in a pair to breed now. */
  pair: boolean;
}

/** What Next steps says a stabled pet is for. */
export interface TargetRole {
  role: Role;
  place: PlanPlace;
  /**
   * What its release costs once the pets that can go at no cost have gone.
   * Null when it is never suggested: it is in the main line, starred, benched,
   * better than the line, or hides a gene that decides.
   */
  cost: TargetCost | null;
}

export interface TargetPlan {
  /** The role of each stabled pet of the target's species that can take part. */
  roles: Map<number, TargetRole>;
  /** Pairs to breed now. Each needs one empty space for its foal. */
  pairs: number;
  /** Whom to release for a number of spaces, as Next steps lists them. */
  suggest: (
    spaces: number,
    options?: { quality?: ReadonlyMap<number, number>; except?: ReadonlySet<number> },
  ) => {
    releases: { id: number; cost: TargetCost }[];
    next: { id: number; cost: TargetCost } | null;
    short: Gender[];
  };
}

/** The plan of Next steps for the stabled pets of one species. */
export function targetPlan(input: {
  target: RosterTarget;
  /** The stabled pets of the species. */
  pets: readonly Pet[];
  loci: ReadonlyMap<number, PetLoci>;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  options: GuideOptions;
}): TargetPlan {
  const { target, pets, loci, magnitudes, options } = input;
  const { list, stable } = weighStable({
    targets: target.wanted,
    genes: target.genes,
    magnitudes,
    attributes: getAllAttributeNames(target.species).map((a) => a.toLowerCase()),
    pets,
    loci,
    picked: options.picked,
  });
  const guide = buildGuide(list, stable, options);
  const places = planPlaces(guide);
  const named = (r: Pick<Release, 'lost' | 'restarts' | 'pair'>): TargetCost => ({
    lost: r.lost.map((i) => list[i].gene),
    restarts: r.restarts.map((i) => list[i].gene),
    pair: r.pair !== null,
  });
  const none: TargetCost = { lost: [], restarts: [], pair: false };
  const row = (r: Release) => ({ id: r.member.pet.id, cost: named(r) });
  const free = new Set(guide.releases.map((r) => r.member.pet.id));
  const kept = guide.members.filter((m) => !free.has(m.pet.id));
  const inPlan = new Map(guide.costly.map(({ member: m }) => [m.pet.id, named(releaseCost(m, kept, guide.crosses))]));
  return {
    pairs: guide.crosses.length,
    roles: new Map(
      guide.members.map(({ pet: { id }, role }) => [
        id,
        {
          role,
          place: places.get(id) ?? 'out',
          cost: free.has(id) ? none : (inPlan.get(id) ?? null),
        },
      ]),
    ),
    suggest: (spaces, options) => {
      const { suggested, next, short } = suggestReleases(list, guide, spaces, options);
      return { releases: suggested.map(row), next: next && row(next), short };
    },
  };
}

/**
 * Quality of each stabled pet, for ties in the order of the releases. It reads
 * the breed settings of the Quality column, so every list gets the same order.
 */
export async function qualityOf(
  species: string,
  pets: readonly Pet[],
  settings: Record<string, unknown>,
): Promise<Map<number, number>> {
  const { scores } = await scoreStable({
    species,
    pets,
    focusBreed: String(settings['quality.focusBreed'] ?? ''),
    breedLockWeight: parseBreedLockWeight(settings['quality.breedLockWeight']),
  });
  return new Map([...scores].map(([id, score]) => [id, score.atRiskCapability]));
}

/** `targetPlan` for a species' active target, or null when it has none. */
export async function loadTargetPlan(
  species: string,
  pets: readonly Pet[],
  options: GuideOptions,
): Promise<(TargetPlan & { name: string }) | null> {
  const target = (await loadActiveTargets([species])).get(species);
  if (!target) return null;
  const [loci, magnitudes] = await Promise.all([
    loadAllPetLoci(pets.map((p) => p.id)),
    attributeMagnitudesFor(species),
  ]);
  return { name: target.name, ...targetPlan({ target, pets, loci, magnitudes, options }) };
}

/**
 * A pet's genome as the draft of a new target: generic genes, plus those of
 * its own breed when the table has any. The editor can take the breed's genes
 * out again, but could not bring this pet's versions of them back in. Null
 * when the genome shows no gene to aim for.
 */
export async function targetDraftFromPet(
  pet: Pick<Pet, 'id' | 'species' | 'breed'>,
): Promise<{ breed: string | null; genes: Map<string, Allele> } | null> {
  const species = normalizeSpecies(pet.species);
  const [genes, magnitudes, loci] = await Promise.all([
    getParsedGenesCached(species),
    attributeMagnitudesFor(species),
    loadAllPetLoci([pet.id]),
  ]);
  const genome = loci.get(pet.id);
  if (!genome) return null;
  const breed = pet.breed && Object.values(genes).some((g) => g.breed === pet.breed) ? pet.breed : null;
  const targets = targetFromPet(genome, genes, breed, magnitudes);
  return targets.size > 0 ? { breed, genes: targets } : null;
}
