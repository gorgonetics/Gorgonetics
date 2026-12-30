/**
 * Target genome: the genotype a breeding project wants at each gene, and how
 * far an animal or a pair is from it (issue #674).
 *
 * A target gene is `D` or `R`, the two genotypes that breed true. `x` is only
 * a step towards one of them, so it is never a target. A gene absent from the
 * map means "any".
 *
 * `?` is a gene the player's Genetics skill does not show. It is unknown, not
 * missing, so nothing here counts it as either.
 *
 * Odds treat genes as inherited independently, as the rest of the app does.
 *
 * Pure: no DB, no Svelte.
 */

import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import { type AttributeMagnitudes, EMPTY_MAGNITUDES, magnitudeOf } from '#lib/utils/attributePoints.js';
import type { Expression } from '#lib/utils/attributeStudy.js';
import { offspringDistribution } from '#lib/utils/breedingGenetics.js';
import { fromGeneId } from '#lib/utils/geneAnalysis.js';
import { type Allele, isBreedGeneric } from '#lib/utils/geneticQuality.js';
import { compareGeneIds } from '#lib/utils/lociCodec.js';
import type { PetLoci } from '#lib/utils/petLoci.js';

/** Gene id to the genotype wanted there. */
export type Targets = ReadonlyMap<string, Allele>;

type GeneTable = Readonly<Record<string, ParsedGeneRecord>>;

export function isTargetAllele(value: unknown): value is Allele {
  return value === GeneType.DOMINANT || value === GeneType.RECESSIVE;
}

const sorted = (entries: Iterable<[string, Allele]>): Map<string, Allele> =>
  new Map([...entries].sort(([a], [b]) => compareGeneIds(a, b)));

// --- Stored form ---

/** The stored JSON. Throws on a value that is not `D` or `R`. */
export function encodeTargets(targets: Targets): string {
  for (const [gene, value] of targets) {
    if (!isTargetAllele(value)) throw new Error(`Target gene ${gene} must be D or R, not ${JSON.stringify(value)}`);
  }
  return JSON.stringify(Object.fromEntries(sorted(targets)));
}

/** Inverse of `encodeTargets`. Null when the text is not a map of `D` and `R`. */
export function decodeTargets(json: unknown): Map<string, Allele> | null {
  if (typeof json !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (!entries.every((entry): entry is [string, Allele] => isTargetAllele(entry[1]))) return null;
  return sorted(entries);
}

// --- Scope and starting points ---

/** The generic genes, plus `breed`'s own when one is given, in genome order. */
export function genesInScope(genes: GeneTable, breed: string | null = null): string[] {
  return Object.keys(genes)
    .filter((id) => isBreedGeneric(genes[id]) || (!!breed && genes[id].breed === breed))
    .sort(compareGeneIds);
}

/** Points assumed for a declared effect the study has not measured. */
export const UNMEASURED_EFFECT_POINTS = 1;

export interface VersionEffect {
  /** Lowercased attribute name. */
  attribute: string;
  /** Signed points; the declared sign times `UNMEASURED_EFFECT_POINTS` when not measured. */
  points: number;
  measured: boolean;
}

/** What one version of a gene does to an attribute, or null when it does nothing. */
export function versionEffect(
  gene: ParsedGeneRecord,
  id: string,
  version: Allele,
  magnitudes: AttributeMagnitudes,
): VersionEffect | null {
  const dominant = version === GeneType.DOMINANT;
  const attribute = dominant ? gene.dominantAttribute : gene.recessiveAttribute;
  const sign = dominant ? gene.dominantSign : gene.recessiveSign;
  if (!attribute || !sign) return null;
  const expression: Expression = dominant ? 'dominant' : 'recessive';
  const size = magnitudeOf(magnitudes, id, expression);
  const assumed = sign === '+' ? UNMEASURED_EFFECT_POINTS : -UNMEASURED_EFFECT_POINTS;
  return { attribute, points: size ?? assumed, measured: size !== undefined };
}

/**
 * What breeding `target` true changes per attribute (lowercased), against the
 * other version. On horse chromosome 1 one gene moves two attributes.
 *
 * `magnitudes` must be a scoring table, not a display copy: a scoring table
 * holds a swing gene as its measured gap, a display copy (`withAssumedSplits`)
 * can drop one side of it, which would then count as unmeasured.
 */
export function targetGains(
  gene: ParsedGeneRecord,
  id: string,
  target: Allele,
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
): Map<string, number> {
  const other = target === GeneType.DOMINANT ? GeneType.RECESSIVE : GeneType.DOMINANT;
  const gains = new Map<string, number>();
  const wanted = versionEffect(gene, id, target, magnitudes);
  const avoided = versionEffect(gene, id, other, magnitudes);
  if (wanted) gains.set(wanted.attribute, wanted.points);
  if (avoided) gains.set(avoided.attribute, (gains.get(avoided.attribute) ?? 0) - avoided.points);
  return gains;
}

/** The version with the better effect in total points, or null when neither is. */
export function betterVersion(
  gene: ParsedGeneRecord,
  id: string,
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
): Allele | null {
  let gain = 0;
  for (const points of targetGains(gene, id, GeneType.RECESSIVE, magnitudes).values()) gain += points;
  if (gain === 0) return null;
  return gain > 0 ? GeneType.RECESSIVE : GeneType.DOMINANT;
}

/** The better version of every gene in scope that has one. */
export function bestTarget(
  genes: GeneTable,
  breed: string | null = null,
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
): Map<string, Allele> {
  const targets = new Map<string, Allele>();
  for (const id of genesInScope(genes, breed)) {
    const better = betterVersion(genes[id], id, magnitudes);
    if (better) targets.set(id, better);
  }
  return targets;
}

/** An animal's genome as a target: `x` becomes the better version, `?` is left out. */
export function targetFromPet(
  loci: PetLoci,
  genes: GeneTable,
  breed: string | null = null,
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
): Map<string, Allele> {
  const targets = new Map<string, Allele>();
  for (const id of genesInScope(genes, breed)) {
    const type = loci.get(id);
    if (isTargetAllele(type)) targets.set(id, type);
    else if (type === GeneType.MIXED) {
      const better = betterVersion(genes[id], id, magnitudes);
      if (better) targets.set(id, better);
    }
  }
  return targets;
}

// --- Worth ---

/** The highest value the game displays for an attribute. */
export const ATTRIBUTE_CAP = 100;
/** What a point past `ATTRIBUTE_CAP` counts for. */
export const OVER_CAP_WEIGHT = 0.25;

/**
 * What finishing one gene is worth, for ordering the genes to work on.
 *
 * `values` holds the current attribute values by lowercased name, the lower
 * of the two parents'. An attribute it does not name counts in full. Each
 * gene is judged against those values alone, so a sum over several genes
 * does not account for one of them using up another's room under the cap.
 */
export function geneWorth(
  gene: ParsedGeneRecord,
  id: string,
  target: Allele,
  values: Readonly<Record<string, number | undefined>> = {},
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
): number {
  let worth = 0;
  for (const [attribute, gain] of targetGains(gene, id, target, magnitudes)) {
    const value = values[attribute];
    const room = value === undefined ? Number.POSITIVE_INFINITY : Math.max(0, ATTRIBUTE_CAP - value);
    const fits = Math.min(gain, room);
    worth += fits + (gain - fits) * OVER_CAP_WEIGHT;
  }
  return worth;
}

// --- Progress ---

/** Copies of the target version an animal can pass on, or null when its gene is not shown. */
export function targetCopies(type: GeneType | undefined, target: Allele): 0 | 1 | 2 | null {
  if (type === GeneType.MIXED) return 1;
  if (!isTargetAllele(type)) return null;
  return type === target ? 2 : 0;
}

export type LocusState =
  /** Both parents breed true. */
  | 'done'
  /** Each parent has a copy to pass. */
  | 'both-can-pass'
  | 'one-can-pass'
  /** Neither parent has a copy, another stabled animal does. */
  | 'in-stable'
  | 'nobody';

/**
 * Where a pair stands at one target gene. `unknown` when a gene that is not
 * shown decides the answer, so an unread gene is never reported as missing.
 */
export function locusStatus(
  target: Allele,
  sire: GeneType | undefined,
  dam: GeneType | undefined,
  stable: Iterable<GeneType | undefined> = [],
): LocusState | 'unknown' {
  const s = targetCopies(sire, target);
  const d = targetCopies(dam, target);
  if (s === null || d === null) return 'unknown';
  if (s === 2 && d === 2) return 'done';
  if (s > 0 && d > 0) return 'both-can-pass';
  if (s > 0 || d > 0) return 'one-can-pass';
  let hidden = false;
  for (const type of stable) {
    const copies = targetCopies(type, target);
    if (copies === null) hidden = true;
    else if (copies > 0) return 'in-stable';
  }
  return hidden ? 'unknown' : 'nobody';
}

export interface ChromosomeProgress {
  chromosome: string;
  /** Target genes on the chromosome. */
  targets: number;
  /** Both parents breed true. */
  done: number;
  /** A parent has no copy, so no foal of this pair can breed true. */
  blocked: number;
  /** Not shown in a parent, and not blocked by the other. */
  unknown: number;
  /** Summed worth of the unfinished genes, `unknown` ones left out. */
  worthLeft: number;
  /**
   * Chance that one foal breeds true at every unfinished gene, `unknown` ones
   * left out. 1 when none is left.
   */
  chance: number;
}

/** A pair's progress per chromosome, in chromosome order. */
export function chromosomeProgress(
  targets: Targets,
  sire: PetLoci,
  dam: PetLoci,
  worthOf: (gene: string, target: Allele) => number,
): ChromosomeProgress[] {
  const rows = new Map<string, ChromosomeProgress>();
  for (const [gene, target] of sorted(targets)) {
    const chromosome = fromGeneId(gene)?.chromosome;
    if (!chromosome) continue;
    let row = rows.get(chromosome);
    if (!row) {
      row = { chromosome, targets: 0, done: 0, blocked: 0, unknown: 0, worthLeft: 0, chance: 1 };
      rows.set(chromosome, row);
    }
    row.targets++;
    const s = targetCopies(sire.get(gene), target);
    const d = targetCopies(dam.get(gene), target);
    if (s === 2 && d === 2) {
      row.done++;
    } else if (s === 0 || d === 0) {
      row.blocked++;
      row.worthLeft += worthOf(gene, target);
      row.chance = 0;
    } else if (s === null || d === null) {
      row.unknown++;
    } else {
      row.worthLeft += worthOf(gene, target);
      row.chance *= (s / 2) * (d / 2);
    }
  }
  return [...rows.values()];
}

export interface AnimalProgress {
  /** Genes that breed true. */
  onTarget: number;
  /** Genes with one copy (`x`). */
  carrier: number;
  /** Genes with no copy: this animal blocks them in any foal. */
  blocked: string[];
  /** Genes this animal's genome does not show. */
  hidden: number;
}

export function animalProgress(loci: PetLoci, targets: Targets): AnimalProgress {
  const progress: AnimalProgress = { onTarget: 0, carrier: 0, blocked: [], hidden: 0 };
  for (const [gene, target] of targets) {
    const copies = targetCopies(loci.get(gene), target);
    if (copies === null) progress.hidden++;
    else if (copies === 2) progress.onTarget++;
    else if (copies === 1) progress.carrier++;
    else progress.blocked.push(gene);
  }
  return progress;
}

/** Copies still to replace: two per blocked gene, one per carrier. Zero is on target. */
export const allelesToGo = (p: AnimalProgress) => 2 * p.blocked.length + p.carrier;

export interface PairOutlook {
  /** P(the foal is on target at every gene). */
  pOnTarget: number;
  /** P(the foal has exactly `k` alleles to go), by `k`. */
  toGo: number[];
  /** Expected genes on target in the foal. */
  expected: number;
  /** Genes no foal of the pair can reach. */
  blocked: string[];
}

/** One foal of a pair against the target. Genes either parent hides are left out. */
export function pairOutlook(a: PetLoci, b: PetLoci, targets: Targets): PairOutlook {
  let pOnTarget = 1;
  let expected = 0;
  const blocked: string[] = [];
  // Alleles to go is a sum of independent per-gene counts (0, 1 or 2), so its
  // distribution is an exact convolution.
  let toGo = [1];
  for (const [gene, target] of targets) {
    const dist = offspringDistribution(a.get(gene) ?? GeneType.UNKNOWN, b.get(gene) ?? GeneType.UNKNOWN);
    if (dist.unknown > 0) continue;
    const p = dist[target];
    if (p === 0) blocked.push(gene);
    pOnTarget *= p;
    expected += p;
    const step = [p, dist.x, target === GeneType.RECESSIVE ? dist.D : dist.R];
    const next = new Array<number>(toGo.length + 2).fill(0);
    toGo.forEach((q, k) => {
      for (let i = 0; i < 3; i++) next[k + i] += q * step[i];
    });
    toGo = next;
  }
  return { pOnTarget, toGo, expected, blocked };
}

/** P(fewer than `k` alleles to go): a foal closer than an animal `k` away. */
export const closerThan = (toGo: readonly number[], k: number) =>
  toGo.slice(0, Math.max(0, k)).reduce((a, b) => a + b, 0);
