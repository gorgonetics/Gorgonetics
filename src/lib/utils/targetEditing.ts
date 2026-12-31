/**
 * Edits to a target genome, and what it changes for one animal (issue #674).
 * Every edit returns a new map, so an undo history can hold the old ones.
 *
 * Pure: no DB, no Svelte.
 */

import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import { type AttributeMagnitudes, EMPTY_MAGNITUDES } from '#lib/utils/attributePoints.js';
import { type Allele, isBreedGeneric } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { type Targets, versionEffect } from '#lib/utils/targetGenome.js';

const otherVersion = (version: Allele): Allele =>
  version === GeneType.DOMINANT ? GeneType.RECESSIVE : GeneType.DOMINANT;

/**
 * The next step of a click: the better version, the other one, any. A gene
 * with no better version starts at `D`.
 */
export function nextVersion(current: Allele | undefined, better: Allele | undefined): Allele | undefined {
  const first = better ?? GeneType.DOMINANT;
  if (current === undefined) return first;
  return current === first ? otherVersion(first) : undefined;
}

/** `targets` with one gene set, or cleared to "any" with `undefined`. */
export function withVersion(targets: Targets, gene: string, version: Allele | undefined): Map<string, Allele> {
  const next = new Map(targets);
  if (version) next.set(gene, version);
  else next.delete(gene);
  return next;
}

/** Whether every gene of `row` that has a better version is set to it. */
export function isRowBest(targets: Targets, row: readonly string[], best: Targets): boolean {
  const useful = row.filter((gene) => best.has(gene));
  return useful.length > 0 && useful.every((gene) => targets.get(gene) === best.get(gene));
}

/**
 * Set a row to its best genes, or clear it when it already is. Setting leaves
 * genes with no better version as they are; clearing clears them too.
 */
export function toggleRow(targets: Targets, row: readonly string[], best: Targets): Map<string, Allele> {
  const next = new Map(targets);
  if (isRowBest(targets, row, best)) for (const gene of row) next.delete(gene);
  else
    for (const gene of row) {
      const better = best.get(gene);
      if (better) next.set(gene, better);
    }
  return next;
}

/**
 * Change the breed in scope: the old breed's own genes leave the target and
 * the new breed's come in at their best. Generic genes do not change. `best`
 * must cover the new scope.
 */
export function changeBreed(
  targets: Targets,
  genes: Readonly<Record<string, ParsedGeneRecord>>,
  breed: string | null,
  best: Targets,
): Map<string, Allele> {
  const next = new Map([...targets].filter(([gene]) => !genes[gene]?.breed || genes[gene].breed === breed));
  if (breed) {
    for (const [gene, version] of best) {
      if (genes[gene]?.breed === breed && !next.has(gene)) next.set(gene, version);
    }
  }
  return next;
}

/** How many of the genes with a better version are set to it. */
export function countBest(targets: Targets, best: Targets): { set: number; useful: number } {
  let set = 0;
  for (const [gene, version] of best) if (targets.get(gene) === version) set++;
  return { set, useful: best.size };
}

export interface AttributeGain {
  /** Measured points, signed. */
  points: number;
  /** Changes of unknown size that raise the attribute. */
  unmeasuredUp: number;
  /** Changes of unknown size that lower it. */
  unmeasuredDown: number;
}

export interface TargetGains {
  /** By lowercased attribute; one with no change is absent. */
  byAttribute: Map<string, AttributeGain>;
  /** Target genes this animal's genome does not show, left out of the gains. */
  hidden: number;
}

/** A mixed gene expresses its dominant version. */
const expressedVersion = (type: GeneType) => (type === GeneType.RECESSIVE ? GeneType.RECESSIVE : GeneType.DOMINANT);

/**
 * What an animal's attributes would gain if its genes matched the target.
 * Genes left at "any" stay as the animal has them. `inactive` says which genes
 * do nothing for the animal (another breed's). `breed` is the target's: an
 * animal of another one loses the effects of its own breed's genes.
 *
 * `magnitudes` must be a scoring table, as for `targetGains`.
 */
export function gainsOver(
  loci: PetLoci,
  targets: Targets,
  genes: Readonly<Record<string, ParsedGeneRecord>>,
  magnitudes: AttributeMagnitudes = EMPTY_MAGNITUDES,
  inactive: (gene: ParsedGeneRecord) => boolean = () => false,
  breed: string | null = null,
): TargetGains {
  const byAttribute = new Map<string, AttributeGain>();
  let hidden = 0;
  const add = (effect: ReturnType<typeof versionEffect>, direction: 1 | -1) => {
    if (!effect) return;
    const gain = byAttribute.get(effect.attribute) ?? { points: 0, unmeasuredUp: 0, unmeasuredDown: 0 };
    byAttribute.set(effect.attribute, gain);
    if (effect.measured) gain.points += direction * effect.points;
    else if (direction * effect.points > 0) gain.unmeasuredUp++;
    else gain.unmeasuredDown++;
  };
  for (const [id, target] of targets) {
    const gene = genes[id];
    if (!gene) continue;
    const type = loci.get(id);
    if (type === undefined || type === GeneType.UNKNOWN) {
      hidden++;
      continue;
    }
    const expressed = expressedVersion(type);
    const off = inactive(gene);
    if (expressed === target && !off) continue;
    add(versionEffect(gene, id, target, magnitudes), 1);
    if (!off) add(versionEffect(gene, id, expressed, magnitudes), -1);
  }
  if (breed) {
    for (const [id, type] of loci) {
      const gene = genes[id];
      if (!gene || targets.has(id) || type === GeneType.UNKNOWN) continue;
      if (isBreedGeneric(gene) || gene.breed === breed || inactive(gene)) continue;
      add(versionEffect(gene, id, expressedVersion(type), magnitudes), -1);
    }
  }
  return { byAttribute, hidden };
}
