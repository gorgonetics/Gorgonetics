/**
 * Phase 0 of the appearance study: is horse appearance a function of the
 * genes, in a shape the study engine can learn? See
 * `docs/design/appearance-study-v1.md` §3.
 *
 * Every check here works on horses whose appearance descriptor has been
 * paired to their genome (`appearanceLog.ts`). Nothing is fitted: each
 * check only compares horses that the genes say must look the same, and
 * reports where they do and do not. The answer decides whether the integer
 * solver of `attributeStudy.ts` carries over.
 *
 * The parameter → category map below is a **hypothesis** from names only.
 * The gene data gives each gene a coarse `appearance` category and nothing
 * else, so the checks test this map rather than assume it.
 */

import { HORSE_BREEDS } from '#lib/types/index.js';

/** One gene's appearance category and owning breed (`''` = every breed). */
export interface GeneMeta {
  category: string;
  breed: string;
}

/** A horse whose descriptor is paired with its genome. */
export interface ProbeHorse {
  /** Gene file name. */
  id: string;
  /** Full breed name from the genome, or `''` when it cannot be read. */
  breed: string;
  /** Gene id → allele (`D` | `R` | `x` | `?`). */
  genes: Record<string, string>;
  /** Appearance parameters from the descriptor. */
  params: Record<string, number>;
  /** Breed code from the descriptor's `breed=` field. */
  descriptorBreed: string;
}

/** Hypothesised parameter → gene category, from names only. */
export const PARAM_CATEGORY: Readonly<Record<string, string>> = {
  coatcolorh: 'Coat',
  coatcolors: 'Coat',
  coatcolorv: 'Coat',
  coatsheen: 'Coat',
  hasunnaturalcoat: 'Coat',
  dapple: 'Coat',
  flaxen: 'Coat',
  bay: 'Coat',
  hasfeathering: 'Hair',
  hasluscioushair: 'Hair',
  hasnomane: 'Hair',
  scalebody: 'Scale',
  scalelegs: 'Scale',
  scalelegslength: 'Scale',
  scaleneck: 'Scale',
  scaleheadwidth: 'Scale',
  scaleheadlength: 'Scale',
  scaleears: 'Scale',
  scaletail: 'Scale',
  hashorn: 'Horn',
  horntype: 'Horn',
  horncolorh: 'Horn',
  horncolors: 'Horn',
  horncolorv: 'Horn',
  scalehorn: 'Horn',
  glowcolorh: 'Aura',
  glowcolors: 'Aura',
  glowcolorb: 'Aura',
  rand_glow: 'Aura',
  ismagical: 'Magical',
  hasparticles: 'Magical',
  particleslocation: 'Magical',
  particlestype: 'Magical',
  facemarking: 'Face Markings',
  rand_face: 'Face Markings',
  legmarkinglocs: 'Leg Markings',
  legmarkings: 'Leg Markings',
  rand_leg1: 'Leg Markings',
  rand_leg2: 'Leg Markings',
  rand_leg3: 'Leg Markings',
  rand_leg4: 'Leg Markings',
  haspattern: 'Markings',
  hassabino: 'Markings',
  rand_pat_blanket: 'Markings',
  rand_pat_leopard: 'Markings',
  rand_pat_pinto: 'Markings',
  rand_pat_dapple: 'Markings',
  rand_pat_calico: 'Markings',
  rand_sabino: 'Markings',
  rand_calico: 'Markings',
};

/** Categories that are not appearance: excluded from single-gene differences. */
const NON_APPEARANCE = new Set(['Attributes']);

/** Same genome, different descriptors: the descriptor is not a function of the genome. */
export interface DeterminismBreak {
  genomeKey: string;
  ids: string[];
  descriptorKeys: string[];
}

export interface BreedCheck {
  compared: number;
  mismatches: { id: string; genomeBreed: string; descriptorBreed: string }[];
}

/** For one parameter: do horses identical on its category's genes read the same? */
export interface AdditivityCheck {
  param: string;
  category: string;
  /** Groups of two or more horses with the same breed and the same category genes. */
  groups: number;
  consistent: number;
  /** Groups that disagree, with each horse's value. */
  breaks: { ids: string[]; values: number[] }[];
}

/** Two same-breed horses whose appearance genes differ at exactly one gene. */
export interface SingleGeneDiff {
  gene: string;
  category: string;
  ids: [string, string];
  /** Parameters whose values differ between the two. */
  changed: string[];
  /** Of `changed`, those outside the gene's hypothesised category. */
  outsidePrior: string[];
}

export interface ParamRange {
  param: string;
  min: number;
  max: number;
  distinct: number;
}

export interface ProbeReport {
  horses: number;
  determinism: DeterminismBreak[];
  breed: BreedCheck;
  additivity: AdditivityCheck[];
  /** Parameters with no hypothesised category, not tested for additivity. */
  unmapped: string[];
  singleGene: SingleGeneDiff[];
  ranges: ParamRange[];
}

/**
 * Run every Phase 0 check. `genomeKeys` maps a horse id to a key equal for
 * equal genomes (a content hash); it drives the determinism check, which
 * needs the same horse saved more than once.
 */
export function probeAppearance(
  horses: readonly ProbeHorse[],
  geneMeta: ReadonlyMap<string, GeneMeta>,
  genomeKeys: Readonly<Record<string, string>> = {},
  descriptorKeys: Readonly<Record<string, string>> = {},
): ProbeReport {
  const params = [...new Set(horses.flatMap((h) => Object.keys(h.params)))].sort();
  return {
    horses: horses.length,
    determinism: checkDeterminism(genomeKeys, descriptorKeys),
    breed: checkBreed(horses),
    additivity: params.filter((p) => PARAM_CATEGORY[p]).map((p) => checkAdditivity(horses, geneMeta, p)),
    unmapped: params.filter((p) => !PARAM_CATEGORY[p]),
    singleGene: singleGeneDiffs(horses, geneMeta),
    ranges: params.map((p) => paramRange(horses, p)),
  };
}

export function checkDeterminism(
  genomeKeys: Readonly<Record<string, string>>,
  descriptorKeys: Readonly<Record<string, string>>,
): DeterminismBreak[] {
  const byGenome = new Map<string, string[]>();
  for (const [id, key] of Object.entries(genomeKeys)) {
    if (!(id in descriptorKeys)) continue;
    byGenome.set(key, [...(byGenome.get(key) ?? []), id]);
  }
  const breaks: DeterminismBreak[] = [];
  for (const [genomeKey, ids] of byGenome) {
    const distinct = [...new Set(ids.map((id) => descriptorKeys[id]))];
    if (distinct.length > 1) breaks.push({ genomeKey, ids, descriptorKeys: distinct });
  }
  return breaks;
}

export function checkBreed(horses: readonly ProbeHorse[]): BreedCheck {
  const mismatches: BreedCheck['mismatches'] = [];
  let compared = 0;
  for (const h of horses) {
    const code = HORSE_BREEDS[h.breed];
    if (!code) continue;
    compared++;
    if (code !== h.descriptorBreed) {
      mismatches.push({ id: h.id, genomeBreed: code, descriptorBreed: h.descriptorBreed });
    }
  }
  return { compared, mismatches };
}

export function checkAdditivity(
  horses: readonly ProbeHorse[],
  geneMeta: ReadonlyMap<string, GeneMeta>,
  param: string,
): AdditivityCheck {
  const category = PARAM_CATEGORY[param];
  const groups = new Map<string, ProbeHorse[]>();
  for (const h of horses) {
    if (!h.breed || !(param in h.params)) continue;
    const key = projection(h, geneMeta, (meta) => meta.category === category);
    if (key === null) continue;
    const groupKey = `${h.breed}|${key}`;
    groups.set(groupKey, [...(groups.get(groupKey) ?? []), h]);
  }
  const compared = [...groups.values()].filter((g) => g.length > 1);
  const breaks = compared
    .filter((g) => new Set(g.map((h) => h.params[param])).size > 1)
    .map((g) => ({ ids: g.map((h) => h.id), values: g.map((h) => h.params[param]) }));
  return { param, category, groups: compared.length, consistent: compared.length - breaks.length, breaks };
}

export function singleGeneDiffs(
  horses: readonly ProbeHorse[],
  geneMeta: ReadonlyMap<string, GeneMeta>,
): SingleGeneDiff[] {
  const out: SingleGeneDiff[] = [];
  const known = horses.filter((h) => h.breed);
  for (let i = 0; i < known.length; i++) {
    for (let j = i + 1; j < known.length; j++) {
      const [a, b] = [known[i], known[j]];
      if (a.breed !== b.breed) continue;
      const gene = soleDifference(a, b, geneMeta);
      if (!gene) continue;
      const category = geneMeta.get(gene)?.category ?? '';
      const changed = Object.keys(a.params)
        .filter((p) => p in b.params && a.params[p] !== b.params[p])
        .sort();
      out.push({
        gene,
        category,
        ids: [a.id, b.id],
        changed,
        outsidePrior: changed.filter((p) => PARAM_CATEGORY[p] !== category),
      });
    }
  }
  return out;
}

/**
 * The alleles of `h` at every gene that `include` selects, restricted to
 * generic genes and `h`'s own breed. `null` when any of them is unknown:
 * an unread gene cannot show two horses are the same.
 */
function projection(
  h: ProbeHorse,
  geneMeta: ReadonlyMap<string, GeneMeta>,
  include: (m: GeneMeta) => boolean,
): string | null {
  const parts: string[] = [];
  for (const gene of Object.keys(h.genes).sort()) {
    const meta = geneMeta.get(gene);
    if (!meta || !include(meta) || (meta.breed && meta.breed !== h.breed)) continue;
    const allele = h.genes[gene];
    if (allele === '?') return null;
    parts.push(`${gene}${allele}`);
  }
  return parts.join('');
}

/** The one appearance gene where two horses differ, or `null` for none, several or an unknown. */
function soleDifference(a: ProbeHorse, b: ProbeHorse, geneMeta: ReadonlyMap<string, GeneMeta>): string | null {
  let found: string | null = null;
  for (const gene of Object.keys(a.genes)) {
    const meta = geneMeta.get(gene);
    if (!meta || NON_APPEARANCE.has(meta.category) || (meta.breed && meta.breed !== a.breed)) continue;
    const [x, y] = [a.genes[gene], b.genes[gene]];
    if (x === '?' || y === '?' || y === undefined) return null;
    if (x === y) continue;
    if (found) return null;
    found = gene;
  }
  return found;
}

function paramRange(horses: readonly ProbeHorse[], param: string): ParamRange {
  const values = horses.filter((h) => param in h.params).map((h) => h.params[param]);
  return { param, min: Math.min(...values), max: Math.max(...values), distinct: new Set(values).size };
}
