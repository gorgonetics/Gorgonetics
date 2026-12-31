/**
 * Marginal-capability math for the Genetic Quality Score (see
 * `docs/design/genetic-quality-score-v1.md`).
 *
 * The one idea this module exists to enforce: **a parent is worth what it
 * can pass on, not what it expresses.** `positive_genes` counts expressed
 * effects, so a heterozygous `x` at a recessive-positive locus scores zero
 * — yet that `x` may be the only thing standing between you and the
 * positive. Scoring transmissible *alleles* instead of expressed *effects*
 * is the whole point.
 *
 * The score answers one question, asked two ways:
 *
 *  - **Culling** — "what does my stable lose if this animal goes?"
 *    `scorePet` removes the animal from its own population and measures the
 *    capability that drops out.
 *  - **Breeding** — "what would this pairing add?" `expectedCapabilityGain`
 *    runs the same capability function forward over a foal's genotype
 *    distribution.
 *
 * Same function, different subject, so the two rankings cannot disagree
 * about what a good allele is.
 *
 * A first attempt scored benefit potential *absolutely* — how many good
 * alleles an animal transmits, with a bonus for homozygosity. The design
 * doc records why that failed: summed over 855 signed loci it reproduces
 * `positive_genes` (Spearman 0.63 → 0.81 as the bonus rises) and ranks two
 * known-good breeding horses 15th and 24th of 31. A locked allele twenty
 * other animals also have locked is not worth what a locked allele nobody
 * else carries is worth. Capability is measured against the rest of the
 * herd for exactly that reason.
 *
 * Capability is also weighted by **breed reach**: 677 of the horse gene
 * set's 879 benefit slots are locked to one of ten breeds, so an unweighted
 * ranking is three-quarters decided by material a single-breed player will
 * never use. `breedReach` scales a slot by how many breed targets it can
 * serve — generic serves all of them, locked serves one — which is why a
 * horse with good generic genes now outranks one with the same count of
 * breed-locked material. `GeneticQualityResult` reports the two shares
 * separately so the UI can say which kind an animal holds.
 *
 * A **recessive** benefit needs the allele from both parents, and a pair is
 * one male and one female. So with sexes known, a recessive slot is one
 * supply per sex, each valued like a dominant slot, and an animal is judged
 * against its own sex: a male `R/R` is not backed up by a female `R/R`,
 * because she cannot stand in for him in the pair. A dominant benefit needs
 * one parent only, so it stays one supply over the whole stable.
 *
 * This is **not** the rarity lens. `geneFrequency` reads pool frequency as
 * an estimate of a global property; nothing here claims anything about the
 * world. It asks only "can I already breed this outcome from animals I
 * own", which is a fact about one stable and is *supposed* to move when
 * the stable does.
 *
 * Pure functions over already-loaded loci. No DB, no Svelte.
 */

import type { AlleleDistribution, Gender } from '#lib/types/index.js';
import { GeneType } from '#lib/types/index.js';
import type { GeneSignSummary } from '#lib/utils/breedingGenetics.js';
import { type LocusTally, RARITY_THRESHOLDS, type RarityOptions, rarityBucket } from '#lib/utils/geneFrequency.js';
import type { PetLoci } from '#lib/utils/petLoci.js';

/** The two transmissible alleles. `x` carries one of each; `?` carries neither. */
export type Allele = typeof GeneType.DOMINANT | typeof GeneType.RECESSIVE;

/**
 * What a population can do at one benefit slot.
 *
 *  - `1.0` — some animal is homozygous for the good allele, so the outcome
 *    can be bred true.
 *  - `0.5` — only carriers exist. Reachable, but never reliably.
 *  - `0` — nobody carries it. Out of reach from this stable entirely.
 *
 * **The 2:1 ratio is the whole weighting model.** It says a locked allele
 * is worth exactly twice a carried one, which is the "locked breeds true"
 * intuition expressed as a capability rather than a tuned bonus. An earlier
 * revision had a `TIER_WEIGHT` table and a `LOCK_BONUS` calibrated against
 * a reference collection; both are gone, because this derives what they
 * were approximating and there is nothing left to fit.
 */
export function capability(homozygotes: number, carriers: number): number {
  if (homozygotes > 0) return 1;
  return carriers > 0 ? 0.5 : 0;
}

/**
 * How well the rest of the stable supplies a benefit slot, as a label.
 * Exactly `capability` computed with this animal removed — the names exist
 * for display and explanation, not for arithmetic.
 *
 *  - `sole` — no *other* animal carries the allele (capability 0).
 *  - `partial` — other carriers, none homozygous (capability 0.5).
 *  - `secured` — another animal is homozygous (capability 1).
 *
 * There is no "nothing carries it" tier: tiers are only computed for an
 * allele the animal itself carries, so that case cannot arise.
 */
export type SupplyTier = 'sole' | 'partial' | 'secured';

/** The capability each tier stands for. */
export const TIER_CAPABILITY: Readonly<Record<SupplyTier, number>> = Object.freeze({
  sole: 0,
  partial: 0.5,
  secured: 1,
});

/**
 * Minimum stabled animals before the score means anything. In a one-animal
 * stable every slot tiers `sole` — true, useless, and it reads as a perfect
 * score. Mirrors `SOLE_CARRIER_MIN_PETS` in `geneFrequency`, same reason.
 */
export const MIN_POPULATION = 3;

/** A per-allele count at one locus, keyed by which allele carries it. */
export interface AlleleCounts {
  dom: number;
  rec: number;
}

/**
 * What one benefit slot is and which attribute it moves.
 *
 *  - `add` — the allele expresses a positive effect.
 *  - `clear` — the allele suppresses a negative effect the other allele
 *    would have expressed.
 *
 * `attribute` is the attribute the benefit lands on, which for a `clear` is
 * the attribute of the *negative being avoided* — not the one this allele
 * expresses. Getting that backwards silently mis-files half the
 * per-attribute breakdown at every chromosome-01 locus.
 */
export interface BenefitSlot {
  allele: Allele;
  kind: 'add' | 'clear';
  attribute: string | null;
}

/**
 * The gene metadata this module needs. Defined structurally so the utility
 * stays independent of the service layer; `ParsedGeneRecord` from
 * `geneService` satisfies it.
 */
export interface ScoredGene extends GeneSignSummary {
  dominantAttribute: string | null;
  recessiveAttribute: string | null;
  breed: string;
}

/**
 * A locus no breed owns, so its benefits are live whatever breed you
 * eventually target. The empty string is what `geneService` stores for the
 * data file's blank `breed` column; nothing else means generic.
 */
export function isBreedGeneric(gene: ScoredGene): boolean {
  return gene.breed === '';
}

/**
 * How much one locus's benefits are worth to *this* breeder, in [0, 1].
 * Multiplies the capability a slot contributes; 0 drops the locus outright.
 */
export type BenefitWeight = (gene: ScoredGene) => number;

export interface BreedReachOptions {
  /**
   * How many breeds an offspring could be — `HORSE_BREEDS` has ten. At 0 or
   * 1 every locus weighs 1, which is what a single-breed species needs.
   */
  breedCount: number;
  /** The breed being bred toward. Omit or pass `''` for no commitment. */
  focus?: string;
  /**
   * What a breed-locked slot outside the focus is worth. Defaults to the
   * derived `1 / breedCount`. **Must stay above 0 on the cull path** — see
   * `breedReach`.
   */
  lockWeight?: number;
  /**
   * Floor under the resulting locked weight, derived or requested alike.
   * The cull path's guard against a breed pricing at zero; it lives here so
   * the floor is applied to the same number the derivation produces, rather
   * than to a second copy of it at the call site.
   */
  minWeight?: number;
}

/**
 * Weight benefits by how many breed targets they can serve.
 *
 * A generic allele is live at every target you might pick; a Kurbone allele
 * is live at one of ten. So generic weighs `1` and breed-locked weighs
 * `1 / breedCount` — a count over the target set, not a tuned constant, in
 * the same spirit as `capability`'s 2:1. This is the whole reason a horse
 * with good generic genes outranks one with the same count of breed-locked
 * material: it is a base for any breed, and the arithmetic now says so.
 *
 * Naming a `focus` collapses the target set toward that breed: its loci
 * rise to `1` and the other nine fall to `lockWeight`.
 *
 * **`lockWeight` is a floor, not a filter, and that distinction is the
 * point.** With it at 0 this reproduces the old hard `offspringBreed`
 * scope, which design doc §5 had to forbid on the cull path: under a
 * Kurbone target it scored Roach — sole carrier of three unrecoverable
 * positives at Standardbred, Ilmarian and Plateau Pony loci — at exactly
 * zero and offered her up for release. Any floor above 0 keeps those slots
 * in the arithmetic while stopping them from outranking generic ones, so
 * the cull path can finally take a breed preference. Callers on that path
 * must clamp above 0; `breedReach` will not do it for them, because 0 is a
 * legitimate request from the breeding side, which commits to one foal of
 * one breed.
 */
export function breedReach(opts: BreedReachOptions): BenefitWeight {
  const { breedCount, focus, lockWeight, minWeight } = opts;
  if (breedCount <= 1) return () => 1;
  const locked = Math.max(minWeight ?? 0, lockWeight ?? 1 / breedCount);
  return (gene) => {
    if (isBreedGeneric(gene)) return 1;
    if (focus && gene.breed === focus) return 1;
    return locked;
  };
}

/**
 * How many breeds a gene set actually locks loci to.
 *
 * Counted from the genes, never from the UI's breed list: bee/wasp offers
 * two selectable breeds and locks no locus to either, and taking the UI's
 * number would halve every bee benefit for nothing.
 */
export function breedCountOf(genes: Readonly<Record<string, ScoredGene>>): number {
  const breeds = new Set<string>();
  for (const gene of Object.values(genes)) if (gene.breed) breeds.add(gene.breed);
  return breeds.size;
}

/**
 * The one `breedReach` builder every caller shares, so the roster, the cull
 * walk and the pair ranking cannot end up weighing the same locus
 * differently. Returns `undefined` — meaning "weigh everything 1" — for a
 * gene set with no breed locks at all.
 *
 * `'Mixed'` is not a breed and reads as no focus, matching
 * `isHorseBreedFiltered`, which lets a Mixed target through unfiltered.
 */
export function breedReachFor(
  genes: Readonly<Record<string, ScoredGene>>,
  focus?: string,
  lockWeight?: number,
  minWeight?: number,
): BenefitWeight | undefined {
  const breedCount = breedCountOf(genes);
  if (breedCount <= 1) return undefined;
  return breedReach({ breedCount, focus: focus === 'Mixed' ? '' : focus, lockWeight, minWeight });
}

/**
 * Read a persisted breed-lock-weight setting. `'auto'` — the shipped
 * default — means "derive it", which `breedReach` does when `lockWeight` is
 * undefined; anything unparseable means the same rather than a guess.
 *
 * Pure, so it sits beside the weight it feeds rather than in the DB-aware
 * service. A component reading the setting should not have to import the
 * query layer to interpret it, and a test stubbing that layer should not
 * have to re-implement this.
 */
export function parseBreedLockWeight(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === 'auto') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

/**
 * Enumerate the good outcomes each allele at one locus could deliver.
 *
 * A `D` allele can **add a positive** (the dominant effect is good) or
 * **mask a negative** (the recessive effect is bad, and any `D` prevents
 * the homozygous-recessive genotype that would express it).
 *
 * An `R` allele can **add a positive** (the recessive effect is good) or
 * **be the half you need to escape a dominant negative** (only an `R/R`
 * offspring avoids it).
 *
 * Both can fire on the same allele. In the horse gene set that happens at
 * exactly 24 loci — the whole of chromosome 01, `Virility− / Temperament+`
 * — where `R` yields two slots and `D` yields none. Nowhere else in the
 * genome carries a double benefit.
 */
export function benefitSlots(gene: ScoredGene): BenefitSlot[] {
  const slots: BenefitSlot[] = [];
  if (gene.dominantSign === '+') {
    slots.push({ allele: GeneType.DOMINANT, kind: 'add', attribute: gene.dominantAttribute });
  }
  if (gene.recessiveSign === '-') {
    slots.push({ allele: GeneType.DOMINANT, kind: 'clear', attribute: gene.recessiveAttribute });
  }
  if (gene.recessiveSign === '+') {
    slots.push({ allele: GeneType.RECESSIVE, kind: 'add', attribute: gene.recessiveAttribute });
  }
  if (gene.dominantSign === '-') {
    slots.push({ allele: GeneType.RECESSIVE, kind: 'clear', attribute: gene.dominantAttribute });
  }
  return slots;
}

/**
 * Liability slots per allele: transmitting this allele can make an
 * offspring express a negative.
 *
 * Asymmetric with benefits on purpose. A transmitted `D` at a
 * dominant-negative locus **guarantees** expression, because `D` expresses
 * whenever present. A transmitted `R` at a recessive-negative locus only
 * bites if the other parent also passes `R`. Same count, different
 * severity — recorded here, not yet weighted (see the design doc §11).
 */
export function liabilityCounts(gene: GeneSignSummary): AlleleCounts {
  return {
    dom: gene.dominantSign === '-' ? 1 : 0,
    rec: gene.recessiveSign === '-' ? 1 : 0,
  };
}

/**
 * Probability this genotype passes `allele` to an offspring: 1 for the
 * matching homozygote, 0.5 for `x`, 0 otherwise. `?` passes nothing
 * knowable.
 */
export function transmissionProbability(type: GeneType, allele: Allele): number {
  if (type === GeneType.MIXED) return 0.5;
  return type === allele ? 1 : 0;
}

/** Does this genotype carry at least one copy of `allele`? */
export function carries(type: GeneType, allele: Allele): boolean {
  return type === GeneType.MIXED || type === allele;
}

/**
 * Per-locus homozygote and carrier counts over a population. Counts rather
 * than pre-divided frequencies because capability is a carrier question,
 * not a frequency question — the distinction that separates this module
 * from `geneFrequency`.
 */
export interface AlleleTally {
  /** Animals reading `D` — homozygous dominant, breeds true. */
  homD: number;
  /** Animals carrying at least one dominant allele (`D` or `x`). */
  carD: number;
  /** Animals reading `R` — homozygous recessive, breeds true. */
  homR: number;
  /** Animals carrying at least one recessive allele (`R` or `x`). */
  carR: number;
}

const EMPTY_TALLY: Readonly<AlleleTally> = Object.freeze({ homD: 0, carD: 0, homR: 0, carR: 0 });

/**
 * Tally homozygotes and carriers at every locus across a population.
 *
 * `?` contributes nothing — not to a carrier count and not to a homozygote
 * count. It means the owner's Genetics level had not revealed that gene,
 * uniformly across the whole collection, so a locus nobody can read must
 * never tier as `sole`.
 *
 * Deliberately unscoped by breed: which loci get *scored* is the caller's
 * decision, but a tally is per-gene and does not change with the offspring
 * breed under consideration.
 */
export function tallyAlleles(byPet: Iterable<PetLoci>): Map<string, AlleleTally> {
  const out = new Map<string, AlleleTally>();
  for (const loci of byPet) {
    for (const [geneId, type] of loci) {
      if (type !== GeneType.DOMINANT && type !== GeneType.RECESSIVE && type !== GeneType.MIXED) continue;
      let tally = out.get(geneId);
      if (!tally) {
        tally = { homD: 0, carD: 0, homR: 0, carR: 0 };
        out.set(geneId, tally);
      }
      if (type === GeneType.DOMINANT) {
        tally.homD += 1;
        tally.carD += 1;
      } else if (type === GeneType.RECESSIVE) {
        tally.homR += 1;
        tally.carR += 1;
      } else {
        tally.carD += 1;
        tally.carR += 1;
      }
    }
  }
  return out;
}

/** The tally for a locus, or an all-zero tally if absent. */
export function tallyFor(tallies: Map<string, AlleleTally>, geneId: string): AlleleTally {
  return tallies.get(geneId) ?? EMPTY_TALLY;
}

/** Homozygote and carrier counts for one allele of a tally. */
function countsFor(tally: AlleleTally, allele: Allele): { hom: number; car: number } {
  return allele === GeneType.DOMINANT ? { hom: tally.homD, car: tally.carD } : { hom: tally.homR, car: tally.carR };
}

/**
 * How well the rest of the stable supplies `allele`, excluding the animal
 * whose genotype is `ownType`.
 *
 * Leave-one-out is the whole point: without it every carrier reads its own
 * allele back as coverage and a sole source looks no different from a
 * common allele. Callers must only ask about an allele the animal actually
 * carries — the counts are decremented on that assumption, and clamped so
 * a stale or unscoped tally cannot produce a negative.
 */
export function supplyTier(tally: AlleleTally, allele: Allele, ownType: GeneType): SupplyTier {
  const { hom, car } = countsFor(tally, allele);
  const otherHomozygotes = Math.max(0, hom - (ownType === allele ? 1 : 0));
  if (otherHomozygotes > 0) return 'secured';
  return Math.max(0, car - 1) > 0 ? 'partial' : 'sole';
}

/**
 * Capability this animal alone contributes at a slot it carries: 1 if it
 * breeds the allele true, 0.5 if it merely carries it.
 */
function ownCapability(ownType: GeneType, allele: Allele): number {
  return ownType === allele ? 1 : 0.5;
}

/**
 * How much the stable needs this animal for one allele it carries, read off
 * the same leave-one-out step as the score:
 *
 *  - `sole` — no other animal carries it.
 *  - `lock` — others carry it, but no other animal breeds it true.
 *  - `backed` — the rest of the stable supplies it; nothing is lost.
 *
 * The first two are exactly the alleles that add to `atRiskCapability`.
 */
export type QualityStanding = 'sole' | 'lock' | 'backed';

const STANDING_RANK: Readonly<Record<QualityStanding, number>> = { backed: 0, lock: 1, sole: 2 };

/** One benefit slot behind the score: what it is, and what it adds. */
export interface QualityContribution {
  gene: string;
  allele: Allele;
  kind: BenefitSlot['kind'];
  attribute: string | null;
  standing: Exclude<QualityStanding, 'backed'>;
  /**
   * Set when the standing was read against this sex only: a recessive
   * allele, scored with sexes known. `sole` then means the only carrier of
   * that sex.
   */
  sex?: Gender;
  generic: boolean;
  /** Its part of `atRiskCapability`, weighted like the headline. */
  value: number;
}

/**
 * The animal's sex and the tally of its own sex (itself included), so a
 * recessive allele is judged against the animals that can take its place
 * in a pair. `scoreGroup` builds it from a sex map.
 */
export interface Pairing {
  sex: Gender;
  sameSex: Map<string, AlleleTally>;
}

export interface ScorePetOptions {
  /**
   * Scale each locus's benefits by what they are worth to this breeder —
   * `breedReach` is the one implementation. A locus weighing 0 is skipped
   * outright.
   *
   * Omit to weigh every locus 1, the default: offspring can be of a breed
   * neither parent is, so a third breed's allele is live material rather
   * than dead weight.
   */
  weight?: BenefitWeight;
  /**
   * Filled with the strongest standing at every locus where the animal
   * carries a benefit allele — the per-cell reading of the Quality lens.
   * Opt-in: the cull walk scores thousands of times and needs none of it.
   */
  standing?: Map<string, QualityStanding>;
  /**
   * Judge recessive alleles against the animal's own sex. Omit when the sex
   * is unknown: every allele is then judged against the whole stable.
   */
  pairing?: Pairing;
}

export interface GeneticQualityResult {
  /**
   * The headline: capability that would leave with this animal, in units of
   * benefit slots × reliability. Zero means everything it supplies is
   * available elsewhere — nothing is lost by letting it go.
   */
  atRiskCapability: number;
  /**
   * The breed-generic share of `atRiskCapability` — capability at loci no
   * breed owns, so it is a base for any breed the player later targets.
   * Together with `breedCapability` it partitions the headline exactly.
   *
   * Weighted like the headline, not a raw slot count: a split whose parts
   * did not add up to the number beside them would invite exactly the
   * mis-reading the two columns exist to prevent.
   */
  genericCapability: number;
  /** The breed-locked share of `atRiskCapability`. */
  breedCapability: number;
  /**
   * Benefit slots no other animal carries at all — for a recessive allele
   * judged by sex, no other animal of its sex.
   */
  soleSourceSlots: number;
  /**
   * The breed-generic part of `soleSourceSlots`. The strongest single
   * signal a roster can show: the only animal carrying an allele that
   * every breed can use.
   */
  genericSoleSourceSlots: number;
  /**
   * Benefit slots no other animal can breed true, though carriers exist —
   * of its sex, for a recessive allele judged by sex.
   */
  soleLockSlots: number;
  /**
   * Negative-allele capability that would also leave — the upside of
   * culling. Reported beside the headline, never netted into it: a breeder
   * wants both numbers, and the house precedent is separate columns over
   * composites.
   */
  liabilityAtRisk: number;
  /**
   * `atRiskCapability` split by the attribute each benefit targets. Keys
   * are lowercase, as stored in the parsed effect columns; a benefit whose
   * gene names no attribute is omitted rather than bucketed under a
   * placeholder.
   */
  byAttribute: Record<string, number>;
  /**
   * The slots that make up `atRiskCapability`, in genome order. They sum to
   * it exactly, so a UI can name the genes behind the number.
   */
  contributions: QualityContribution[];
}

function emptyResult(): GeneticQualityResult {
  return {
    atRiskCapability: 0,
    genericCapability: 0,
    breedCapability: 0,
    soleSourceSlots: 0,
    genericSoleSourceSlots: 0,
    soleLockSlots: 0,
    liabilityAtRisk: 0,
    byAttribute: {},
    contributions: [],
  };
}

/**
 * Score one animal by the capability that would leave with it.
 *
 * `tallies` must be built from a population that **includes** this animal —
 * the leave-one-out step subtracts it back out. Passing a tally that
 * already excludes it double-discounts and understates every slot. The same
 * holds for `opts.pairing.sameSex`.
 */
export function scorePet(
  loci: PetLoci,
  genes: Readonly<Record<string, ScoredGene>>,
  tallies: Map<string, AlleleTally>,
  opts: ScorePetOptions = {},
): GeneticQualityResult {
  const result = emptyResult();

  for (const [geneId, type] of loci) {
    if (type === GeneType.UNKNOWN) continue;
    const gene = genes[geneId];
    if (!gene) continue;
    const weight = opts.weight ? opts.weight(gene) : 1;
    if (weight <= 0) continue;

    const slots = benefitSlots(gene);
    const liabilities = liabilityCounts(gene);
    if (slots.length === 0 && liabilities.dom === 0 && liabilities.rec === 0) continue;

    const generic = isBreedGeneric(gene);
    const tally = tallyFor(tallies, geneId);

    for (const allele of [GeneType.DOMINANT, GeneType.RECESSIVE] as const) {
      if (!carries(type, allele)) continue;
      // The other parent must pass a recessive too, so only the animal's own
      // sex can replace it in a pair.
      const bySex = allele === GeneType.RECESSIVE ? opts.pairing : undefined;
      const tier = supplyTier(bySex ? tallyFor(bySex.sameSex, geneId) : tally, allele, type);
      const without = TIER_CAPABILITY[tier];
      const delta = Math.max(0, ownCapability(type, allele) - without);
      // A positive delta outside `sole` can only be a homozygote whose
      // allele others merely carry.
      const standing: QualityStanding = delta === 0 ? 'backed' : tier === 'sole' ? 'sole' : 'lock';
      if (opts.standing && slots.some((slot) => slot.allele === allele)) {
        const before = opts.standing.get(geneId);
        if (!before || STANDING_RANK[standing] > STANDING_RANK[before]) opts.standing.set(geneId, standing);
      }
      if (delta === 0) continue;

      for (const slot of slots) {
        if (slot.allele !== allele) continue;
        const value = delta * weight;
        result.contributions.push({
          gene: geneId,
          allele,
          kind: slot.kind,
          attribute: slot.attribute,
          standing: standing === 'sole' ? 'sole' : 'lock',
          ...(bySex ? { sex: bySex.sex } : {}),
          generic,
          value,
        });
        result.atRiskCapability += value;
        if (generic) result.genericCapability += value;
        else result.breedCapability += value;
        if (tier === 'sole') {
          result.soleSourceSlots += 1;
          if (generic) result.genericSoleSourceSlots += 1;
        } else if (tier === 'partial' && type === allele) result.soleLockSlots += 1;
        if (slot.attribute) {
          result.byAttribute[slot.attribute] = (result.byAttribute[slot.attribute] ?? 0) + value;
        }
      }

      // Weighted on the same axis as the benefits: a Kurbone negative only
      // ever bites an offspring you breed as a Kurbone, so a breeder who is
      // not must not be credited full value for shedding it.
      const liability = allele === GeneType.DOMINANT ? liabilities.dom : liabilities.rec;
      if (liability > 0) result.liabilityAtRisk += delta * liability * weight;
    }
  }

  return result;
}

/**
 * Share of a stable's total at-risk capability held by each animal.
 *
 * The denominator that makes a percentage honest. "56% of your stable's
 * irreplaceable genetics" is a real quantity against a real total, unlike a
 * fraction of a perfect-genome ideal — which, being a constant, cannot
 * change any ranking and merely rescales the absolute score this module
 * exists to avoid.
 *
 * Returns 0 for every animal when nothing in the stable is irreplaceable.
 */
export function capabilityShare(results: Iterable<[number, GeneticQualityResult]>): Map<number, number> {
  const entries = [...results];
  const total = entries.reduce((sum, [, r]) => sum + r.atRiskCapability, 0);
  const out = new Map<number, number>();
  for (const [id, r] of entries) {
    out.set(id, total > 0 ? (100 * r.atRiskCapability) / total : 0);
  }
  return out;
}

/** Whether a population is large enough for the score to mean anything. */
export function hasMeaningfulPopulation(size: number): boolean {
  return size >= MIN_POPULATION;
}

export interface ScoreGroupOptions extends Omit<ScorePetOptions, 'pairing'> {
  /**
   * Each animal's sex. With it, recessive alleles are judged against the
   * animal's own sex (see `Pairing`); an animal missing from the map is
   * judged against the whole group.
   */
  sex?: ReadonlyMap<number, Gender>;
}

/**
 * Score every animal in a group against that same group.
 *
 * The tally is built from exactly `ids`, which is what makes the score
 * relative to the group under consideration rather than to some wider
 * population. `safeCullOrder` relies on that: it re-scores a shrinking set
 * and needs each pass measured against what is actually left.
 *
 * Animals with no entry in `lociByPet` are scored as empty rather than
 * skipped, so a caller iterating the result never has to distinguish
 * "not imported" from "contributes nothing" — both read zero.
 */
export function scoreGroup(
  lociByPet: Map<number, PetLoci>,
  genes: Readonly<Record<string, ScoredGene>>,
  ids: readonly number[],
  opts: ScoreGroupOptions = {},
): Map<number, GeneticQualityResult> {
  const { sex, ...scoreOpts } = opts;
  const empty: PetLoci = new Map();
  const lociOf = (id: number) => lociByPet.get(id) ?? empty;
  const tallies = tallyAlleles(ids.map(lociOf));
  const sameSex = new Map<Gender, Map<string, AlleleTally>>();
  if (sex) {
    for (const g of new Set(ids.map((id) => sex.get(id)))) {
      if (g !== undefined) sameSex.set(g, tallyAlleles(ids.filter((id) => sex.get(id) === g).map(lociOf)));
    }
  }
  const out = new Map<number, GeneticQualityResult>();
  for (const id of ids) {
    const g = sex?.get(id);
    const pairing = g === undefined ? undefined : { sex: g, sameSex: sameSex.get(g) as Map<string, AlleleTally> };
    out.set(id, scorePet(lociOf(id), genes, tallies, { ...scoreOpts, pairing }));
  }
  return out;
}

/**
 * Rarity floor counted by `rareBenefitAlleles`: the first ordinal step below
 * the last frequency threshold in `geneFrequency`. Steps above it (sole
 * carrier, never seen) count too. Derived from `RARITY_THRESHOLDS` rather
 * than written as `3`, so recalibrating the lens cannot silently move what
 * "rare" means here.
 */
const RARE_BUCKET_FLOOR = RARITY_THRESHOLDS.length;

/**
 * Benefit alleles this animal carries that are rare in the population.
 *
 * Deliberately delegates to `geneFrequency.rarityBucket` rather than
 * recomputing: rarity already has one definition in this app, including its
 * sample-size gates, and a second one would drift.
 *
 * **Counted on the ordinal scale, not the raw frequency, and that is the
 * point.** A continuous rarity value resolves every tie it is given, which
 * leaves any criterion behind it dead code. Bucketing collapses the near-
 * identical members of a sibling cluster back into genuine ties, so a later
 * criterion can decide between them.
 *
 * Restricted to benefit-bearing alleles. Rarity over every locus is
 * dominated by the ~520 unsigned ones and ranks animals by how genetically
 * unusual they are rather than by how much rare *useful* material they hold.
 */
export function rareBenefitAlleles(
  loci: PetLoci,
  genes: Readonly<Record<string, ScoredGene>>,
  frequencies: Map<string, LocusTally>,
  opts: RarityOptions = {},
): number {
  let count = 0;
  for (const [geneId, type] of loci) {
    if (type === GeneType.UNKNOWN) continue;
    const gene = genes[geneId];
    if (!gene) continue;
    const tally = frequencies.get(geneId);
    if (!tally) continue;
    for (const slot of benefitSlots(gene)) {
      if (!carries(type, slot.allele)) continue;
      const bucket = rarityBucket(tally, slot.allele, opts);
      if (bucket !== null && bucket >= RARE_BUCKET_FLOOR) count += 1;
    }
  }
  return count;
}

/** One animal's position in the greedy release order. */
export interface CullStep {
  id: number;
  /** Capability lost by releasing it at this point in the sequence. */
  cost: number;
  /**
   * The breed-generic part of `cost`. Broken out because it is the part no
   * change of breeding plan can make irrelevant, so a release that costs
   * only breed-locked capability is a materially easier call than one of
   * the same price that costs generic.
   */
  genericCost: number;
  /** Liability that leaves with it — the tie-break among free releases. */
  liabilityRemoved: number;
}

export interface SafeCullOrderOptions {
  /**
   * What a release costs something this score does not measure, given the ids
   * that stay. Compared in order, before the capability lost, ascending. All
   * zeros is no cost. The service passes the cost to the active target genome.
   */
  costFirst?: (id: number, stay: readonly number[]) => readonly number[];
  /**
   * Animals excluded from release outright, whatever they score. The
   * genetic measure has no view on why an animal is wanted — a mount is
   * kept for reasons no genome explains — so the exemption is declared, not
   * inferred.
   */
  pinned?: ReadonlySet<number>;
  /**
   * Compared **before** liability, ascending. Lower is released first.
   * The service supplies rare-benefit-allele counts.
   *
   * Rarity outranks liability deliberately: a rare beneficial allele, once
   * released, may be unrecoverable, whereas a negative allele can be bred
   * out later. Irreversible loss beats a temporary cost. Measured on the
   * reference stable, liability-first fires exactly once in nine — and
   * fires on the animal holding the most rare material.
   */
  primaryTiebreak?: ReadonlyMap<number, readonly number[]>;
  /**
   * Compared **after** liability, ascending. The service supplies the
   * attribute total, which only ever separates animals the genetic measure
   * has already called equal — a determinism device, not a value axis. A
   * mount is kept by pinning it, not by out-scoring the genome.
   */
  secondaryTiebreak?: ReadonlyMap<number, readonly number[]>;
  /**
   * A partition of the animals and the smallest count of any part the walk
   * may leave behind. An animal whose part is already at or below `min` is
   * never released. The service passes sex: freeing slots for six pairs is
   * pointless if it leaves five males.
   *
   * The score cannot see this. Foals are cheap to release because they are
   * young copies of their parents, and foal sex is random, so a sex-blind
   * walk drains whichever sex happens to be scarce. Rare but terminal:
   * simulated over twenty rounds on the reference stable, one run in twelve
   * lost the ability to form any pair at all. With the floor, none did.
   */
  groupFloor?: { group: ReadonlyMap<number, string>; min: number };
  /**
   * Order by `cost − liabilityRemoved` instead of cost alone, so an animal
   * that takes more negatives with it than positives goes first. The cost
   * reported on each step is still the capability lost.
   *
   * Off by default: it spends potential to buy cleanliness. Measured over
   * forty breeding rounds on the reference stable, locked-in negatives rose
   * by 12 slot-units under the plain walk and by about 4 under this one, for
   * roughly 2 slot-units less capability out of the 58 gained. That is a
   * strategy, so the player chooses it.
   */
  netLiability?: boolean;
  /**
   * Benefit weighting, applied at every re-score in the walk.
   *
   * A breed preference reaches the cull path **only** through this, and
   * only as a `breedReach` whose `lockWeight` is above 0. A weight that
   * zeroes a breed turns the walk back into the breed-scoped cull §5
   * forbids, which released the sole carrier of three unrecoverable
   * positives. The clamp is the caller's; see `breedReach`.
   */
  weight?: BenefitWeight;
  /** Each animal's sex, so recessive alleles are judged per sex at every re-score. */
  sex?: ReadonlyMap<number, Gender>;
}

/**
 * Two tuples rather than one because liability is **not** precomputable:
 * `liabilityAtRisk` is itself leave-one-out, so it changes as the herd
 * shrinks and can only be measured inside the walk. That forces the
 * caller's criteria to be split around it.
 */

/** Lexicographic ascending compare of two tie-break tuples. */
function compareTiebreak(a: readonly number[], b: readonly number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface SafeCullResult {
  /**
   * The chosen releases **in order**. Order is load bearing: each step's
   * cost is measured against what remained at that point, so the set is
   * only this cheap if released as this sequence.
   *
   * With a `target`, the list is that long (or shorter if the population
   * floor intervened) and may contain steps that cost something. Without
   * one, it stops at the first release that would cost anything.
   */
  releases: CullStep[];
  /** Capability lost across the whole list. */
  totalCost: number;
  /**
   * The next release beyond the list, or `null` when the population floor
   * ended the walk. Lets the UI say "a seventh would cost 0.5" rather than
   * the list just stopping.
   *
   * Returned as the walk's own pick, not merely its cost: re-deriving the
   * cheapest animal afterwards would ignore the tie-breaks `pick()` applies,
   * so on a tie the UI could name a different animal than the one the walk
   * would actually take next.
   */
  next: CullStep | null;
}

/**
 * Choose which animals to release, greedily, cheapest first.
 *
 * The real question is "the game lets me breed six pairs, so I must free
 * six slots — which six, and what does it cost me?" With `target` set the
 * walk returns exactly that many (subject to the floor) even when some cost
 * something; without it, it stops at the first release that would.
 *
 * **Why this exists rather than sorting by `scorePet`:** leave-one-out is
 * not additive. Where two animals are the only carriers of an allele, each
 * scores zero — the other covers it — yet releasing both loses the allele.
 * Selecting the bottom N from a sorted column is exactly that mistake; on
 * the reference stable it costs 0.5 capability that the individual scores
 * all reported as free. Re-scoring after each removal is what makes the
 * answer honest, and it is why the result is an ordered list rather than a
 * set.
 *
 * Takes a breed preference only as a *weight*, never as a filter. A
 * breeding plan commits to one pairing and may be scoped hard to the breed
 * it targets; releasing an animal is irreversible against every breed you
 * might later target, so no locus may fall out of a cull entirely. See the
 * design doc §5 — the hard-scoped version of this recommended releasing the
 * sole carrier of three unrecoverable positives. A `breedReach` weight with
 * a floor above 0 ranks that animal low without ever calling it free.
 *
 * Stops at `MIN_POPULATION`: below it every slot tiers `sole` and the
 * measure stops discriminating, so it must not keep authorising releases.
 */
export function safeCullOrder(
  lociByPet: Map<number, PetLoci>,
  genes: Readonly<Record<string, ScoredGene>>,
  ids: readonly number[],
  opts: SafeCullOrderOptions & { target?: number } = {},
): SafeCullResult {
  const pinned = opts.pinned ?? new Set<number>();
  const primary = opts.primaryTiebreak;
  const secondary = opts.secondaryTiebreak;
  const floor = opts.groupFloor;
  const target = opts.target;
  const remaining = [...ids];
  const releases: CullStep[] = [];
  let totalCost = 0;

  /** The ordering key: capability lost, or net of the liability it takes along. */
  const key = (s: CullStep) => (opts.netLiability ? s.cost - s.liabilityRemoved : s.cost);

  /** Parts of the partition the walk may not shrink further. */
  const heldGroups = (): Set<string> => {
    const held = new Set<string>();
    if (!floor) return held;
    const counts = new Map<string, number>();
    for (const id of remaining) {
      const g = floor.group.get(id);
      if (g !== undefined) counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    for (const [g, n] of counts) if (n <= floor.min) held.add(g);
    return held;
  };

  const pick = (): CullStep | null => {
    const first = new Map<number, readonly number[]>();
    if (opts.costFirst) for (const id of remaining) if (!pinned.has(id)) first.set(id, opts.costFirst(id, remaining));
    const scored = scoreGroup(lociByPet, genes, remaining, { weight: opts.weight, sex: opts.sex });
    const held = heldGroups();
    let best: CullStep | null = null;
    for (const id of remaining) {
      if (pinned.has(id)) continue;
      const g = floor?.group.get(id);
      if (g !== undefined && held.has(g)) continue;
      const r = scored.get(id);
      if (!r) continue;
      const step: CullStep = {
        id,
        cost: r.atRiskCapability,
        genericCost: r.genericCapability,
        liabilityRemoved: r.liabilityAtRisk,
      };
      if (best === null) {
        best = step;
        continue;
      }
      // Cheapest first; then the caller's primary criterion (rarity); then
      // the animal whose departure clears the most negatives; then the
      // secondary criterion (attributes); then id, so the walk is
      // deterministic rather than dependent on input order.
      const cmpPrimary = primary ? compareTiebreak(primary.get(step.id) ?? [], primary.get(best.id) ?? []) : 0;
      const cmpSecondary = secondary ? compareTiebreak(secondary.get(step.id) ?? [], secondary.get(best.id) ?? []) : 0;
      const cmpFirst = compareTiebreak(first.get(step.id) ?? [], first.get(best.id) ?? []);
      const better =
        cmpFirst !== 0
          ? cmpFirst < 0
          : key(step) !== key(best)
            ? key(step) < key(best)
            : cmpPrimary !== 0
              ? cmpPrimary < 0
              : step.liabilityRemoved !== best.liabilityRemoved
                ? step.liabilityRemoved > best.liabilityRemoved
                : cmpSecondary !== 0
                  ? cmpSecondary < 0
                  : step.id < best.id;
      if (better) best = step;
    }
    return best;
  };

  while (remaining.length > MIN_POPULATION) {
    if (target !== undefined && releases.length >= target) break;
    const best = pick();
    if (best === null) break;
    // Without a target, stop before paying anything — measured on the same
    // key the walk orders by. In `netLiability` mode the cheapest pick is
    // often one that costs capability and clears more of it, so testing raw
    // cost here would abort the walk on its very first choice.
    if (target === undefined && key(best) > 0) return { releases, totalCost, next: best };
    releases.push(best);
    totalCost += best.cost;
    remaining.splice(remaining.indexOf(best.id), 1);
  }

  return { releases, totalCost, next: remaining.length > MIN_POPULATION ? pick() : null };
}

/** Where a population stands against what its allele pool could ever lock. */
export interface CapabilitySummary {
  /** Capability held now: locked slots count 1, carried-only slots 0.5. */
  capability: number;
  /**
   * Slots at least one animal carries — the most breeding from this pool can
   * ever lock. An allele nobody carries cannot be bred into existence, so
   * this, not `ceiling`, is the number a breeding loop converges toward.
   */
  reachable: number;
  /** Every benefit slot in the gene set: the genome's own ceiling. */
  ceiling: number;
  /**
   * The same three numbers over breed-generic loci only.
   *
   * Reported as raw slot-units, never weighted: this is a progress readout
   * against a fixed ceiling, and a denominator that moved with a weighting
   * setting would make "78% of reachable" mean something different on two
   * machines. The horse gene set has 202 generic benefit slots against 677
   * breed-locked ones, so a single-breed breeder's real ceiling is the
   * generic block plus one breed's ~68 — a very different target from the
   * 879 the unsplit figure implies.
   */
  generic: { capability: number; reachable: number; ceiling: number };
}

/**
 * Sum the population's capability and its reachable ceiling.
 *
 * Exists so the breeding view can say when "Reach new ground" has run out of
 * ground. Simulated over forty rounds on the reference stable the loop
 * converged to 99.2–99.6% of `reachable` under every policy tried, and the
 * reach objective's expected gain *per pair* fell below one slot-unit at
 * round six, with the stable already holding 97.7% of what it could reach.
 *
 * `weight` exists so a caller can measure the same quantity the cull walk
 * prices in — pass the walk's own weight and the two are directly
 * comparable. The service's readout leaves it off on purpose: a progress
 * bar whose denominator moved with a settings change would be unreadable.
 * `reachable` and `ceiling` stay raw slot counts either way; only
 * `capability` is scaled.
 *
 * Pass `bySex` (the same animals split by sex) to price recessive slots as
 * `scorePet` does with sexes known; the cull walk's costs then add up to
 * exactly the drop in this total. A recessive slot then counts once per
 * sex in all three numbers.
 */
export function capabilitySummary(
  lociByPet: Iterable<PetLoci>,
  genes: Readonly<Record<string, ScoredGene>>,
  opts: { weight?: BenefitWeight; bySex?: Readonly<Record<Gender, Iterable<PetLoci>>> } = {},
): CapabilitySummary {
  const tallies = tallyAlleles(lociByPet);
  const sexTallies = opts.bySex ? Object.values(opts.bySex).map((group) => tallyAlleles(group)) : null;
  const perSex = (slot: BenefitSlot) => sexTallies !== null && slot.allele === GeneType.RECESSIVE;
  /**
   * Capability and carrying supplies at one slot. A recessive with sexes
   * known is one supply per sex, as `scorePet` prices it.
   */
  const supplies = (geneId: string, slot: BenefitSlot, tally: AlleleTally): { cap: number; carried: number } => {
    const groups = perSex(slot) ? (sexTallies as Map<string, AlleleTally>[]).map((t) => tallyFor(t, geneId)) : [tally];
    let cap = 0;
    let carried = 0;
    for (const t of groups) {
      const c = countsFor(t, slot.allele);
      cap += capability(c.hom, c.car);
      if (c.car > 0) carried += 1;
    }
    return { cap, carried };
  };
  let held = 0;
  let reachable = 0;
  let ceiling = 0;
  const generic = { capability: 0, reachable: 0, ceiling: 0 };
  for (const [geneId, gene] of Object.entries(genes)) {
    const w = opts.weight ? opts.weight(gene) : 1;
    if (w <= 0) continue;
    const slots = benefitSlots(gene);
    const isGeneric = isBreedGeneric(gene);
    const units = slots.reduce((n, slot) => n + (perSex(slot) ? 2 : 1), 0);
    ceiling += units;
    if (isGeneric) generic.ceiling += units;
    const tally = tallies.get(geneId);
    if (!tally) continue;
    for (const slot of slots) {
      const { cap: raw, carried } = supplies(geneId, slot, tally);
      const cap = raw * w;
      held += cap;
      reachable += carried;
      if (isGeneric) {
        generic.capability += cap;
        generic.reachable += carried;
      }
    }
  }
  return { capability: held, reachable, ceiling, generic };
}

/**
 * A breeding pool's tallies: the whole pool, and the males and females
 * apart, so a foal's recessive gain is priced per sex.
 */
export interface PoolTallies {
  all: Map<string, AlleleTally>;
  bySex: readonly [Map<string, AlleleTally>, Map<string, AlleleTally>];
}

export function tallyPool(males: Iterable<PetLoci>, females: Iterable<PetLoci>): PoolTallies {
  const m = [...males];
  const f = [...females];
  return { all: tallyAlleles([...m, ...f]), bySex: [tallyAlleles(m), tallyAlleles(f)] };
}

/**
 * Chance a foal is male: the sire's share of the pair's virility. The
 * player's approximation, not a known game formula — the exact proportion
 * is not known. Even odds when neither parent has any virility to share.
 */
export function maleFoalProbability(sireVirility: number, damVirility: number): number {
  const sire = Math.max(0, sireVirility);
  const total = sire + Math.max(0, damVirility);
  return total > 0 ? sire / total : 0.5;
}

/** `expectedCapabilityGain` at one locus of a pool, per sex. The one call both breeding views share. */
export function poolCapabilityGain(
  dist: AlleleDistribution,
  gene: ScoredGene,
  geneId: string,
  pool: PoolTallies,
  pMale = 0.5,
): number {
  const [m, f] = pool.bySex;
  return expectedCapabilityGain(
    dist,
    gene,
    tallyFor(pool.all, geneId),
    [tallyFor(m, geneId), tallyFor(f, geneId)],
    pMale,
  );
}

/** Gain at one slot from a foal homozygous with `pHom`, a carrier with `pX`, over a base capability. */
function slotGain(pHom: number, pX: number, base: number): number {
  if (base >= 1) return 0;
  return pHom * (1 - base) + pX * Math.max(0, 0.5 - base);
}

/**
 * Capability a foal is expected to add at one locus, given its genotype
 * distribution and what the stable can already do.
 *
 * The breeding-side counterpart of `scorePet`, running the same capability
 * function forward instead of backward. Because a foal can only realise
 * capability its parents actually supply, an allele nobody carries can
 * never be credited.
 *
 * `tally` must cover the whole stable, parents included: a pairing that
 * merely reproduces what the herd already breeds true adds nothing, and
 * that has to fall out of the arithmetic rather than be special-cased.
 *
 * Pass `bySex` (the male and female tallies at this locus) to price
 * recessive slots as `scorePet` and `capabilitySummary` do: one supply per
 * sex, and the foal joins one of them — male with `pMale` (see
 * `maleFoalProbability`), female otherwise. `bySex` is `[male, female]`.
 */
export function expectedCapabilityGain(
  dist: AlleleDistribution,
  gene: ScoredGene,
  tally: AlleleTally,
  bySex?: readonly [AlleleTally, AlleleTally],
  pMale = 0.5,
): number {
  let gain = 0;
  for (const slot of benefitSlots(gene)) {
    const pHomozygous = slot.allele === GeneType.DOMINANT ? dist.D : dist.R;
    if (bySex && slot.allele === GeneType.RECESSIVE) {
      const [m, f] = bySex;
      gain += pMale * slotGain(pHomozygous, dist.x, capability(m.homR, m.carR));
      gain += (1 - pMale) * slotGain(pHomozygous, dist.x, capability(f.homR, f.carR));
      continue;
    }
    const { hom, car } = countsFor(tally, slot.allele);
    gain += slotGain(pHomozygous, dist.x, capability(hom, car));
  }
  return gain;
}
