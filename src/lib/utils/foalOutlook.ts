/**
 * What the offspring of a pair would be, measured against a target genome
 * (issue #674): how many target genes breed true, which can be gained or lost
 * against each parent, and what changes in the attributes.
 *
 * Genes are treated as inherited independently, so every figure here is exact
 * under that assumption: the count of genes breeding true is a convolution of
 * the per-gene odds, not a simulation. A target gene that either parent hides
 * is left out of all counts, so the foal and both parents are compared over
 * the same genes.
 *
 * Pure: no DB, no Svelte.
 */

import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import { offspringDistribution } from '#lib/utils/breedingGenetics.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { type Targets, targetCopies, versionEffect } from '#lib/utils/targetGenome.js';

type GeneTable = Readonly<Record<string, ParsedGeneRecord>>;
export type Side = 'sire' | 'dam';
/** Worth in points of one target gene, for ordering. */
export type WorthOf = (gene: string, target: Allele) => number;

const { DOMINANT, RECESSIVE, MIXED } = GeneType;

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

// --- One gene ---

export interface GeneForecast {
  gene: string;
  target: Allele;
  /** Copies of the target version, null when the genome hides the gene. */
  sire: 0 | 1 | 2 | null;
  dam: 0 | 1 | 2 | null;
  /** Chance of a foal with no copy, one copy, and breeding true; null when a parent hides the gene. */
  foal: readonly [number, number, number] | null;
}

export function forecastGenes(targets: Targets, sire: PetLoci, dam: PetLoci): GeneForecast[] {
  return [...targets].map(([gene, target]) => {
    const s = targetCopies(sire.get(gene), target);
    const d = targetCopies(dam.get(gene), target);
    if (s === null || d === null) return { gene, target, sire: s, dam: d, foal: null };
    const pass = [s / 2, d / 2];
    const both = pass[0] * pass[1];
    const none = (1 - pass[0]) * (1 - pass[1]);
    return { gene, target, sire: s, dam: d, foal: [none, 1 - both - none, both] };
  });
}

/** What a foal can do at a gene against one parent. */
export type GeneChange = 'gain' | 'lose' | 'same' | 'hidden';

export function changeAgainst(g: GeneForecast, side: Side): GeneChange {
  if (!g.foal) return 'hidden';
  if (g[side] === 2) return g.foal[2] < 1 ? 'lose' : 'same';
  return g.foal[2] > 0 ? 'gain' : 'same';
}

// --- Counts ---

/** Chance of exactly `k` successes among independent events, by `k`. */
export function countDistribution(chances: readonly number[]): number[] {
  let certain = 0;
  let dist = [1];
  for (const p of chances) {
    if (p <= 0) continue;
    if (p >= 1) {
      certain++;
      continue;
    }
    const next = new Array<number>(dist.length + 1).fill(0);
    for (let k = 0; k < dist.length; k++) {
      next[k] += dist[k] * (1 - p);
      next[k + 1] += dist[k] * p;
    }
    dist = next;
  }
  return [...new Array<number>(certain).fill(0), ...dist];
}

/** The smallest count that at least a share `q` of the outcomes do not exceed. */
export function percentile(dist: readonly number[], q: number): number {
  let sum = 0;
  for (let k = 0; k < dist.length; k++) {
    sum += dist[k];
    // The slack keeps a rounding error from skipping a count.
    if (sum >= q - 1e-9) return k;
  }
  return dist.length - 1;
}

export interface CopyCounts {
  breedsTrue: number;
  oneCopy: number;
  noCopy: number;
}

export interface FoalSummary {
  /** Target genes both parents show; every count is out of these. */
  compared: number;
  hidden: number;
  sire: CopyCounts;
  dam: CopyCounts;
  /** Averages. */
  foal: CopyCounts;
  /** Genes breeding true in all but the lowest and the highest tenth of foals. */
  low: number;
  high: number;
}

export function summarise(forecasts: readonly GeneForecast[]): FoalSummary {
  const counts = (): CopyCounts => ({ breedsTrue: 0, oneCopy: 0, noCopy: 0 });
  const summary = { compared: 0, hidden: 0, sire: counts(), dam: counts(), foal: counts() };
  const KEYS = ['noCopy', 'oneCopy', 'breedsTrue'] as const;
  const chances: number[] = [];
  for (const g of forecasts) {
    if (!g.foal || g.sire === null || g.dam === null) {
      summary.hidden++;
      continue;
    }
    summary.compared++;
    summary.sire[KEYS[g.sire]]++;
    summary.dam[KEYS[g.dam]]++;
    KEYS.forEach((key, copies) => {
      summary.foal[key] += g.foal?.[copies] ?? 0;
    });
    chances.push(g.foal[2]);
  }
  const dist = countDistribution(chances);
  return {
    ...summary,
    low: percentile(dist, 0.1),
    high: percentile(dist, 0.9),
  };
}

// --- Effects ---

export interface GeneEffect {
  attribute: string;
  /** Points of the wanted version over the other one, null when not measured. */
  points: number | null;
  /** Whether the wanted version raises the attribute. */
  up: boolean;
}

/** What having the wanted version instead of the other one does. */
export function targetEffect(
  gene: ParsedGeneRecord,
  id: string,
  target: Allele,
  magnitudes: AttributeMagnitudes,
): GeneEffect[] {
  const effects = new Map<string, { points: number; measured: boolean }>();
  for (const [version, sign] of [
    [target, 1],
    [target === DOMINANT ? RECESSIVE : DOMINANT, -1],
  ] as const) {
    const effect = versionEffect(gene, id, version, magnitudes);
    if (!effect) continue;
    const sum = effects.get(effect.attribute) ?? { points: 0, measured: true };
    effects.set(effect.attribute, {
      points: sum.points + sign * effect.points,
      measured: sum.measured && effect.measured,
    });
  }
  return [...effects].map(([attribute, { points, measured }]) => ({
    attribute,
    points: measured ? points : null,
    up: points > 0,
  }));
}

/** Measured points of a gene over all attributes. */
export const measuredPoints = (effects: readonly GeneEffect[]) => effects.reduce((sum, e) => sum + (e.points ?? 0), 0);

export interface GeneOdds extends GeneForecast {
  /** Chance per foal of the gain or the loss. */
  chance: number;
  effects: GeneEffect[];
  worth: number;
}

export interface GeneList {
  genes: GeneOdds[];
  /** Genes an average foal gains or loses. */
  expected: number;
  /** Measured points those breed true for, on average. */
  points: number;
}

/** The genes a foal can gain or lose against one parent, the most worth first. */
export function geneList(
  forecasts: readonly GeneForecast[],
  side: Side,
  change: 'gain' | 'lose',
  genes: GeneTable,
  worthOf: WorthOf,
  magnitudes: AttributeMagnitudes,
): GeneList {
  const list = forecasts
    .filter((g) => changeAgainst(g, side) === change)
    .map((g) => {
      const breedsTrue = g.foal?.[2] ?? 0;
      return {
        ...g,
        chance: change === 'gain' ? breedsTrue : 1 - breedsTrue,
        effects: targetEffect(genes[g.gene], g.gene, g.target, magnitudes),
        worth: worthOf(g.gene, g.target),
      };
    })
    .sort((a, b) => b.worth - a.worth || b.chance - a.chance);
  return {
    genes: list,
    expected: list.reduce((sum, g) => sum + g.chance, 0),
    points: list.reduce((sum, g) => sum + g.chance * measuredPoints(g.effects), 0),
  };
}

export interface MissingGene {
  gene: string;
  target: Allele;
  effects: GeneEffect[];
  worth: number;
  /** Other animals with a copy, those that breed true first. */
  holders: { id: number; copies: 1 | 2 }[];
}

/** Target genes neither parent has a copy of, and who does, the most worth first. */
export function missingGenes(
  forecasts: readonly GeneForecast[],
  others: ReadonlyMap<number, PetLoci>,
  genes: GeneTable,
  worthOf: WorthOf,
  magnitudes: AttributeMagnitudes,
): MissingGene[] {
  return forecasts
    .filter((g) => g.sire === 0 && g.dam === 0)
    .map(({ gene, target }) => ({
      gene,
      target,
      effects: targetEffect(genes[gene], gene, target, magnitudes),
      worth: worthOf(gene, target),
      holders: holdersOf(gene, target, others),
    }))
    .sort((a, b) => b.worth - a.worth);
}

export function holdersOf(
  gene: string,
  target: Allele,
  others: ReadonlyMap<number, PetLoci>,
): { id: number; copies: 1 | 2 }[] {
  const holders: { id: number; copies: 1 | 2 }[] = [];
  for (const [id, loci] of others) {
    const copies = targetCopies(loci.get(gene), target);
    if (copies) holders.push({ id, copies });
  }
  return holders.sort((a, b) => b.copies - a.copies);
}

// --- Attributes ---

/** The version an animal shows: one copy of each shows the dominant one. Null when hidden. */
function shown(type: GeneType | undefined): Allele | null {
  if (type === RECESSIVE) return RECESSIVE;
  return type === DOMINANT || type === MIXED ? DOMINANT : null;
}

export interface AttributeChange {
  /** What an average foal shows over each parent, in measured points. */
  over: Record<Side, number>;
  /** Standard deviation between foals of the pair. */
  spread: number;
  /** Effects that can differ between a foal and a parent and have no measured size. */
  unmeasured: number;
  /** Points of the target genes a foal breeds true for, on average, over each parent. */
  breedsTrue: Record<Side, number>;
}

/** What a foal of the pair shows against each parent, by lowercased attribute. */
export function attributeChanges(
  geneIds: readonly string[],
  genes: GeneTable,
  targets: Targets,
  sire: PetLoci,
  dam: PetLoci,
  magnitudes: AttributeMagnitudes,
): Map<string, AttributeChange> {
  const rows = new Map<string, AttributeChange & { variance: number }>();
  const rowOf = (attribute: string) => {
    let row = rows.get(attribute);
    if (!row) {
      row = { over: { sire: 0, dam: 0 }, spread: 0, unmeasured: 0, breedsTrue: { sire: 0, dam: 0 }, variance: 0 };
      rows.set(attribute, row);
    }
    return row;
  };
  for (const id of geneIds) {
    const gene = genes[id];
    const s = sire.get(id);
    const d = dam.get(id);
    const sireShows = shown(s);
    const damShows = shown(d);
    if (!gene || !s || !d || !sireShows || !damShows) continue;
    const pRecessive = offspringDistribution(s, d).R;
    // The gap from the dominant version to the recessive one.
    for (const { attribute, points } of targetEffect(gene, id, RECESSIVE, magnitudes)) {
      const row = rowOf(attribute);
      if (points === null) {
        if (sireShows !== damShows || (pRecessive > 0 && pRecessive < 1)) row.unmeasured++;
        continue;
      }
      row.over.sire += (pRecessive - Number(sireShows === RECESSIVE)) * points;
      row.over.dam += (pRecessive - Number(damShows === RECESSIVE)) * points;
      row.variance += pRecessive * (1 - pRecessive) * points ** 2;
    }
    const target = targets.get(id);
    if (!target) continue;
    const own = { sire: targetCopies(s, target), dam: targetCopies(d, target) };
    const both = ((own.sire ?? 0) / 2) * ((own.dam ?? 0) / 2);
    for (const { attribute, points } of targetEffect(gene, id, target, magnitudes)) {
      if (points === null) continue;
      const row = rowOf(attribute);
      row.breedsTrue.sire += (both - Number(own.sire === 2)) * points;
      row.breedsTrue.dam += (both - Number(own.dam === 2)) * points;
    }
  }
  return new Map([...rows].map(([key, { variance, ...row }]) => [key, { ...row, spread: Math.sqrt(variance) }]));
}

/** Standard deviations either side of the average that hold 8 in 10 of a normal spread. */
export const EIGHT_IN_TEN = 1.28;

// --- Text ---

/** A number to one decimal place at most. */
export const rounded = (value: number) => String(Math.round(value * 10) / 10);

/** As `rounded`, with a sign unless it rounds to zero. */
export function signed(value: number): string {
  const text = rounded(Math.abs(value));
  if (text === '0') return '0';
  return `${value > 0 ? '+' : '−'}${text}`;
}

export function percent(chance: number): string {
  if (chance <= 0) return '0%';
  if (chance < 0.01) return 'under 1%';
  if (chance > 0.99 && chance < 1) return 'over 99%';
  return `${Math.round(chance * 100)}%`;
}

/** "Toughness +5, Virility up, not measured": what a gene does, with names from `nameOf`. */
export function effectText(effects: readonly GeneEffect[], nameOf: (attribute: string) => string): string {
  if (effects.length === 0) return 'no attribute effect';
  return effects
    .map((e) =>
      e.points === null
        ? `${nameOf(e.attribute)} ${e.up ? 'up' : 'down'}, not measured`
        : `${nameOf(e.attribute)} ${signed(e.points)}`,
    )
    .join(', ');
}
