/**
 * What the saved target genomes (issue #674) say about the pets of a roster,
 * and the other way round: a pet's genome as the start of a new target.
 */

import type { Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  buildGuide,
  type GuideOptions,
  type PlanPlace,
  planPlaces,
  type Role,
  weighStable,
} from '#lib/utils/breedingGuide.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
import { animalProgress, type Targets, targetFromPet } from '#lib/utils/targetGenome.js';
import { getAllAttributeNames, normalizeSpecies } from './configService.js';
import { getParsedGenesCached, type ParsedGeneRecord } from './geneService.js';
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

/** What Next steps says a stabled pet is for. */
export interface TargetRole {
  role: Role;
  place: PlanPlace;
  /** New genes that no pet the plan keeps has, so that they leave with this one. */
  lost: string[];
}

/** The role of each stabled pet of the target's species that can take part. */
export function targetRoles(input: {
  target: RosterTarget;
  /** The stabled pets of the species. */
  pets: readonly Pet[];
  loci: ReadonlyMap<number, PetLoci>;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  options: GuideOptions;
}): Map<number, TargetRole> {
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
  const lost = new Map(guide.releases.map((r) => [r.member.pet.id, r.lost.map((i) => list[i].gene)]));
  return new Map(
    guide.members.map(({ pet: { id }, role }) => [
      id,
      { role, place: places.get(id) ?? 'out', lost: lost.get(id) ?? [] },
    ]),
  );
}

/** The plan can do without the pet, so it may be released. */
export const canLeavePlan = ({ place }: TargetRole) => place === 'go' || place === 'no-room';

/** `targetRoles` for a species' active target, or null when it has none. */
export async function loadTargetRoles(
  species: string,
  pets: readonly Pet[],
  options: GuideOptions,
): Promise<{ name: string; roles: Map<number, TargetRole> } | null> {
  const target = (await loadActiveTargets([species])).get(species);
  if (!target) return null;
  const [loci, magnitudes] = await Promise.all([
    loadAllPetLoci(pets.map((p) => p.id)),
    attributeMagnitudesFor(species),
  ]);
  return { name: target.name, roles: targetRoles({ target, pets, loci, magnitudes, options }) };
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
