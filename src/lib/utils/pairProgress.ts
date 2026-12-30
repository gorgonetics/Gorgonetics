/**
 * What a breeding pair should do next towards a target genome (issue #674):
 * the state of each target gene, the order to work on them, the pairs worth
 * breeding, and whether an offspring is worth keeping.
 *
 * Odds treat genes as inherited independently. A gene an animal hides is left
 * out and counted, never read as missing.
 *
 * Pure: no DB, no Svelte.
 */

import type { GeneType } from '#lib/types/index.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { type LocusState, locusStatus, type Targets, targetCopies } from '#lib/utils/targetGenome.js';

export type PairGeneState = LocusState | 'unknown';

/** Worth in points of finishing one gene. */
export type WorthOf = (gene: string, target: Allele) => number;

/**
 * The lower of two parents' attribute values, by lowercased name. A value
 * nobody recorded is no reading, so the other parent's is used alone, and an
 * attribute neither has is absent.
 */
export function lowerValues(
  attributes: readonly string[],
  parents: readonly { attributes_measured: boolean }[],
): Record<string, number> {
  const lowest: Record<string, number> = {};
  for (const parent of parents) {
    if (!parent.attributes_measured) continue;
    for (const attribute of attributes) {
      const value = (parent as unknown as Record<string, unknown>)[attribute];
      if (typeof value === 'number') lowest[attribute] = Math.min(lowest[attribute] ?? value, value);
    }
  }
  return lowest;
}

export interface PairGene {
  gene: string;
  target: Allele;
  state: PairGeneState;
  worth: number;
  /** Copies of the target version, null when the genome does not show it. */
  sire: 0 | 1 | 2 | null;
  dam: 0 | 1 | 2 | null;
  /** Other stabled animals with a copy, those with two first. */
  holders: { id: number; copies: 1 | 2 }[];
}

export interface PairProgress {
  /** Every target gene, in the target's order. */
  genes: Map<string, PairGene>;
  counts: Record<PairGeneState, number>;
  /** Genes one offspring can finish, the most worth first. */
  breedNext: PairGene[];
  /** Genes neither parent has, the most worth first. */
  bringIn: PairGene[];
}

export function pairProgress(
  targets: Targets,
  sire: PetLoci,
  dam: PetLoci,
  /** The other stabled animals, without the pair. */
  others: ReadonlyMap<number, PetLoci>,
  worthOf: WorthOf,
): PairProgress {
  const genes = new Map<string, PairGene>();
  const counts: PairProgress['counts'] = {
    done: 0,
    'both-can-pass': 0,
    'one-can-pass': 0,
    'in-stable': 0,
    nobody: 0,
    unknown: 0,
  };
  for (const [gene, target] of targets) {
    const holders: PairGene['holders'] = [];
    const types: (GeneType | undefined)[] = [];
    for (const [id, loci] of others) {
      const type = loci.get(gene);
      types.push(type);
      const copies = targetCopies(type, target);
      if (copies) holders.push({ id, copies });
    }
    holders.sort((a, b) => b.copies - a.copies);
    const state = locusStatus(target, sire.get(gene), dam.get(gene), types);
    counts[state]++;
    genes.set(gene, {
      gene,
      target,
      state,
      worth: worthOf(gene, target),
      sire: targetCopies(sire.get(gene), target),
      dam: targetCopies(dam.get(gene), target),
      holders,
    });
  }
  // `sort` is stable, so genes of equal worth keep genome order.
  const inState = (...states: PairGeneState[]) =>
    [...genes.values()].filter((g) => states.includes(g.state)).sort((a, b) => b.worth - a.worth);
  return { genes, counts, breedNext: inState('both-can-pass'), bringIn: inState('in-stable', 'nobody') };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one next step: collect missing genes, then finish, then protect. */
export function pairAdvice(counts: PairProgress['counts'], offspring = 'foal'): string {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) return 'This target has no genes yet. Set some under Edit target.';
  const hidden =
    counts.unknown > 0
      ? ` ${plural(counts.unknown, 'gene')} cannot be judged, because a genome hides ${counts.unknown === 1 ? 'it' : 'them'}.`
      : '';
  const missing = counts['in-stable'] + counts.nobody;
  if (missing > 0) {
    return (
      `Collect first: ${plural(missing, 'target gene')} ${missing === 1 ? 'is' : 'are'} in neither parent ` +
      `(${counts['in-stable']} in another stabled pet, ${counts.nobody} in no stabled pet). ` +
      `Bring them in before finishing the rest, because an outside animal sets finished genes back to one copy.${hidden}`
    );
  }
  const single = counts['one-can-pass'];
  if (counts['both-can-pass'] > 0) {
    const rest =
      single > 0
        ? ` ${plural(single, 'more gene')} can only come from one parent, so ${single === 1 ? 'it needs' : 'they need'} a second generation.`
        : '';
    return `Breed this pair: a ${offspring} can finish ${plural(counts['both-can-pass'], 'gene')}.${rest}${hidden}`;
  }
  if (single > 0) {
    return `Only one parent has ${plural(single, 'target gene')}. Keep a ${offspring} that carries ${single === 1 ? 'it' : 'them'}, to replace the parent that does not.${hidden}`;
  }
  if (counts.unknown === total) return `No advice yet.${hidden}`;
  if (counts.unknown > 0) return `Every target gene this pair shows is finished.${hidden}`;
  return 'Finished: both parents breed true at every target gene.';
}

export interface PairScore {
  sire: number;
  dam: number;
  /** Expected worth of the genes this pair has not finished that one offspring breeds true. */
  gain: number;
  /** Genes one parent breeds true that the other has no copy of: every offspring is back to one copy. */
  undone: number;
  /** Genes both parents breed true. */
  done: number;
  /** Genes a parent's genome hides, left out of the rest. */
  hidden: number;
}

export function scorePair(
  targets: Targets,
  sire: PetLoci,
  dam: PetLoci,
  worthOf: WorthOf,
): Omit<PairScore, 'sire' | 'dam'> {
  const score = { gain: 0, undone: 0, done: 0, hidden: 0 };
  for (const [gene, target] of targets) {
    const s = targetCopies(sire.get(gene), target);
    const d = targetCopies(dam.get(gene), target);
    if (s === null || d === null) score.hidden++;
    else if (s === 2 && d === 2) score.done++;
    else if (s > 0 && d > 0) score.gain += (s / 2) * (d / 2) * worthOf(gene, target);
    else if (s === 2 || d === 2) score.undone++;
  }
  return score;
}

/** Every male and female pair, the most expected worth first, then the fewest genes undone. */
export function rankPairs(
  targets: Targets,
  sires: readonly number[],
  dams: readonly number[],
  lociById: ReadonlyMap<number, PetLoci>,
  worthFor: (sire: number, dam: number) => WorthOf,
): PairScore[] {
  const scores: PairScore[] = [];
  for (const sire of sires) {
    const s = lociById.get(sire);
    if (!s) continue;
    for (const dam of dams) {
      const d = lociById.get(dam);
      if (d) scores.push({ sire, dam, ...scorePair(targets, s, d, worthFor(sire, dam)) });
    }
  }
  return scores.sort((a, b) => b.gain - a.gain || a.undone - b.undone || b.done - a.done);
}

export interface OffspringVerdict {
  /** Genes it breeds true and the parent does not. */
  finished: string[];
  /** Genes the parent breeds true and it does not. */
  lost: string[];
  /** Genes that would be in neither animal of the pair any more. */
  gone: string[];
  /** Change in worth over the parent; one copy counts for half. */
  gain: number;
  /** Target genes one of the two hides, left out. */
  hidden: number;
  /** Null when no gene could be compared. */
  keep: boolean | null;
}

/** An offspring in place of the parent of its own sex, with `mate` staying in the pair. */
export function offspringVerdict(
  targets: Targets,
  offspring: PetLoci,
  parent: PetLoci,
  mate: PetLoci,
  worthOf: WorthOf,
): OffspringVerdict {
  const verdict: OffspringVerdict = { finished: [], lost: [], gone: [], gain: 0, hidden: 0, keep: null };
  let compared = 0;
  for (const [gene, target] of targets) {
    const mine = targetCopies(offspring.get(gene), target);
    const old = targetCopies(parent.get(gene), target);
    if (mine === null || old === null) {
      verdict.hidden++;
      continue;
    }
    compared++;
    if (mine === old) continue;
    verdict.gain += ((mine - old) / 2) * worthOf(gene, target);
    if (mine === 2) verdict.finished.push(gene);
    if (old === 2) verdict.lost.push(gene);
    if (mine === 0 && targetCopies(mate.get(gene), target) === 0) verdict.gone.push(gene);
  }
  if (compared > 0) verdict.keep = verdict.gain > 0;
  return verdict;
}
