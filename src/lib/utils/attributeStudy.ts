/**
 * Attribute-effect inference: deriving *how much* each gene is worth.
 *
 * The gene data declares which attribute a gene touches and in which
 * direction (`"Temperament+"`), but never the size of the effect. Every
 * score in the app therefore *counts* positives instead of adding them up.
 * This module recovers the missing magnitudes from a corpus of observed
 * animals, so a positive can eventually be worth its actual points.
 *
 * ## Why this is a deduction, not a fit
 *
 * The game's arithmetic is exact: an attribute is an integer, each active
 * effect moves it by a fixed integer, and a declared `+` is at least `+1`.
 * So this is a system of equations with integer unknowns, not a regression.
 * A finding is either *entailed by the corpus* or it is not; there is no
 * confidence interval hiding a guess. Where the corpus does not entail a
 * magnitude we say so rather than estimating one.
 *
 * ## The two ideas that make it tractable
 *
 * **Project onto one attribute.** Two animals almost never share a whole
 * genome, but they frequently agree on every locus that touches *one*
 * attribute. Matching on that projection — not the genome — is what turns
 * an impossible search into a cheap one. The same pair usually yields a
 * finding for several attributes at once, each from a different projection.
 *
 * **Difference, don't solve.** An observed value is `base + Σ effects`, and
 * `base` is unknown. Subtracting two same-breed animals cancels it, so the
 * unknown base never has to be determined and cross-breed base differences
 * cannot contaminate a finding. Every equation here is a difference for that
 * reason. Animals of different breeds are still compared, but only with the
 * gap between their bases as an explicit unknown — see `crossEquations`. The
 * bases themselves are recovered afterwards, per animal, from the solved
 * magnitudes — see `inferBaselines` — and they do differ by breed.
 *
 * ## Three tiers of finding, which must not be confused
 *
 * A pair differing at exactly one slot yields that slot's magnitude
 * outright — this is the `direct` tier, and it is as certain as the corpus.
 * Substituting known magnitudes into wider pairs then leaves a single
 * unknown and pins that too (`derived`), which roughly doubles the yield.
 * What substitution cannot reach, elimination often can: a slot no one
 * equation isolates may still be forced by several together (`system`, see
 * `determinedSlots`), which roughly doubles the yield again.
 *
 * A derived finding inherits every error upstream of it, so `depth` and
 * `support` travel with each finding and the UI is expected to show them.
 * Collapsing the tiers into one number would launder a chain of
 * substitutions into the same object as a value 200 pairs agree on.
 *
 * ## Disagreement is data
 *
 * A slot whose pairs disagree is not noise to average away — the model
 * forbids it. Either the model is wrong or an animal's attributes are
 * mis-recorded, and the second is overwhelmingly more common. So the
 * majority value wins and every dissenting animal is named in
 * `contradictions`, which in practice is a list of bad rows. Averaging
 * here would destroy the corpus's only self-check.
 *
 * `validate` supplies the other check: it predicts pairs that differ at
 * two or more *already-known* slots — equations no finding was derived
 * from — and reports how many land exactly. That number is the engine's
 * health, and it belongs on screen.
 */

import { type GeneEffectData, isSwingGene, parseEffect } from './geneAnalysis.js';

/** Lowest and highest value the game will display for an attribute. */
const ATTRIBUTE_FLOOR = 0;
const ATTRIBUTE_CEILING = 100;

/**
 * Which allele state expresses an effect. `dominant` covers both `D` and a
 * mixed `x`: per the game, a mixed locus expresses exactly as a dominant
 * one and differs only in what it breeds. There is therefore no separate
 * `x` magnitude to solve for.
 */
export type Expression = 'dominant' | 'recessive';

/** One unknown: what a single gene's effect is worth on a single attribute. */
export interface EffectSlot {
  gene: string;
  expression: Expression;
  /** Lowercased attribute name, matching `parseEffect`. */
  attribute: string;
  sign: 1 | -1;
  /** Owning breed, or `''` for a gene that applies to every breed. */
  breed: string;
  /**
   * The gene's two effects land on this one attribute with opposite signs,
   * and this slot stands for the gap between them — see `buildEffectSlots`.
   */
  swing?: true;
}

/** An animal the corpus can learn from. */
export interface StudySubject {
  id: string;
  breed: string;
  /** Gene id to allele state (`D` | `R` | `x` | `?`). */
  genes: Record<string, string>;
  /** Lowercased attribute name to observed value. */
  attributes: Record<string, number>;
  /**
   * Whether the player can go and re-read this animal's attributes.
   *
   * Only a stabled animal can be checked against the game, which makes it
   * the one kind of evidence a disagreement can be *settled* with. It says
   * nothing about whether the reading is right — an unstabled record is
   * just as likely to be correct, only unfalsifiable.
   */
  stabled?: boolean;
  /**
   * The group whose base this animal reads, when it is not `breed`.
   *
   * `breed` is the pairing pool, and a species paired as one pool (beewasps)
   * has an empty one. Its animals still have a recorded breed, and whether
   * those breeds share one base is an open question the baselines answer —
   * so they are grouped by this, not by the pool. Defaults to `breed`.
   */
  baselineGroup?: string;
}

/**
 * What the corpus entails about one breed's base for one attribute.
 *
 * The base is the value before any gene effect. It is read off animals, not
 * pairs: once every magnitude an animal expresses is known, `value − Σ
 * magnitudes` is its breed's base. Usually some expressed slot is still
 * unknown, and often it is one that *every* animal of the breed expresses —
 * such a slot never differs between two animals, so no difference can
 * separate it from the base. What the corpus pins then is the lump
 * `base + Σ unresolved`, and that is what `value` holds.
 *
 * Nothing bounds the base itself. The displayed attribute is clamped to
 * 0–100, but the base sits under the effects, and on the live corpus a
 * Kurbone's temperament base is at most −36.
 */
/** Another breed whose reading bounds this base: `base = base(breed) + offset`. */
export interface BaseSource {
  breed: string;
  offset: number;
}

export interface BaselineReading {
  /** The baseline group, normally the breed. */
  breed: string;
  /** `base + Σ unresolved`. The base itself when `unresolved` is empty. */
  value: number;
  /** Expressed slots still unknown, as sorted `slotKey`s. */
  unresolved: string[];
  /**
   * Bounds on the base itself, from the declared signs of `unresolved`.
   *
   * A declared `+` is worth at least `+1`, so when every unresolved slot is
   * positive the base is at most `value − |unresolved|`, and symmetrically
   * for negatives. A mix bounds nothing: no magnitude has an upper limit.
   * Both equal `value` when the base is exact. Rests on the declarations,
   * which the study can dispute, so a doubted sign weakens it.
   */
  min: number | null;
  max: number | null;
  /**
   * Per side, set when that bound came through a gap to another breed:
   * `base = base(breed) + offset`, and that breed's own reading supplied it.
   * Absent when the bound is this breed's own. The two sides can come from
   * different breeds, which is how a base gets both bounds at once: one
   * breed's always-on unknown is positive and another's is negative.
   */
  minVia?: BaseSource;
  maxVia?: BaseSource;
  /** Animals reading `value`. */
  support: number;
  /** Animals with the same unresolved set reading something else. */
  dissent: number;
  /** Dissenting animals: each is mis-recorded or sits on a wrong magnitude. */
  dissenters: string[];
  /** A few supporting animals, for "show the work". */
  witnesses: string[];
}

/**
 * The exact gap between two breeds' bases.
 *
 * Breeds paired apart get their gap from the solver: every cross-breed pair
 * carries it as one more unknown slot, pinned like any gene effect. Groups
 * inside one pool (Bee and Wasp) are paired on the assumption that the gap
 * is zero, so the solver cannot test it; there it is read from lumps
 * instead — two groups leaving the *same* slots unresolved differ only by
 * their bases — and a non-zero gap falsifies the pooling.
 */
export interface BaselineOffset {
  breed: string;
  relativeTo: string;
  /** `base(breed) − base(relativeTo)`. */
  offset: number;
  /** Unresolved sets shared by both breeds that give this offset. */
  support: number;
  /** Shared unresolved sets giving another offset. */
  dissent: number;
  /** Distinct animals behind the supporting evidence, on both sides. */
  animals: number;
}

export interface AttributeBaselines {
  /**
   * Per breed, the reading most animals agree on, then the one leaving fewest
   * slots unresolved. Backing comes first: a single animal can leave fewer
   * slots unresolved than the other 240 of its breed, and one mis-recorded
   * reading must not become the breed's base.
   */
  readings: BaselineReading[];
  offsets: BaselineOffset[];
  /**
   * Swing genes in scope, whose dominant effect sits inside the base: no
   * difference can separate it (see `buildEffectSlots`). A breed-locked one
   * moves only its breed's base, and so its gap as well.
   */
  folded?: string[];
}

/**
 * How certain a finding is, and each tier must stay distinguishable.
 *
 *  - `direct` — a pair differing at exactly one slot. As certain as the
 *    corpus.
 *  - `derived` — substitution left a single unknown. Inherits every error
 *    upstream of it, which is what `depth` records.
 *  - `system` — the slot was not the sole unknown in any one equation, but
 *    the equations *together* determine it. Entailed exactly as a `direct`
 *    finding is, and not a fit: see `determinedSlots`.
 */
export type FindingTier = 'direct' | 'derived' | 'system';

export interface StudyFinding {
  gene: string;
  expression: Expression;
  attribute: string;
  /** Signed integer points this effect moves the attribute by. */
  magnitude: number;
  tier: FindingTier;
  /** 0 for `direct`; substitution rounds needed otherwise. */
  depth: number;
  /**
   * Independent equations yielding `magnitude` — except for `system`, where
   * it is the equations that *mention* the slot.
   *
   * The difference matters and the UI must not flatten it: a `direct`
   * support of 4 is four separate confirmations, a `system` support of 4 is
   * four equations that jointly leave one answer and individually confirm
   * nothing.
   */
  support: number;
  /** Independent equations yielding something else. */
  dissent: number;
  /** A few subject-id pairs that witness the finding, for "show the work". */
  witnesses: Array<[string, string]>;
  /**
   * `magnitude` is the gap between the gene's recessive and dominant effect
   * on this attribute, not the recessive effect alone. See `buildEffectSlots`.
   */
  swing?: true;
}

/**
 * Why the corpus doubts a gene's declared effect.
 *
 *  - `contradicts-sign` — the animals consistently move the attribute the
 *    other way. A `+` that reads `-4` is a transcription slip, not a
 *    surprise about the game.
 *  - `no-effect` — an effect is declared, but animals carrying it are
 *    indistinguishable from those that do not. The locus probably belongs
 *    to another attribute, or to none.
 *  - `unstable` — pairs disagree, and no single animal accounts for the
 *    disagreement. One bad reading shows up as one repeat offender; when
 *    the dissent is spread across many animals instead, the thing they
 *    have in common is the declaration.
 *  - `non-integer` — the equations determine this slot, but to a fraction.
 *    The game's arithmetic is integral, so this cannot be a real magnitude:
 *    some animal in the subsystem is mis-recorded. Only a subsystem solve
 *    can raise this, because it is the only tier that combines enough
 *    equations to contradict integrality.
 */
export type GeneDoubtReason = 'contradicts-sign' | 'no-effect' | 'unstable' | 'non-integer';

/**
 * A gene whose declared effect the corpus disputes.
 *
 * The gene table is hand-entered, so it is evidence like any other and can
 * be wrong. These are the slots where the animals and the declaration
 * disagree — each one a specific, checkable question to put to the game,
 * not a vague warning.
 */
export interface GeneDoubt {
  gene: string;
  expression: Expression;
  attribute: string;
  /** The declared direction, `+1` or `-1`. */
  declared: 1 | -1;
  /** What the animals imply instead. Zero means no effect was detectable. */
  observed: number;
  reason: GeneDoubtReason;
  /** Equations behind `observed`. */
  support: number;
  /** Equations implying something else again. */
  dissent: number;
  /** Distinct animals involved, so a wide disagreement can be told from a narrow one. */
  animals: number;
  /** At least one witness pair is stabled on both sides, so this is settleable now. */
  checkable: boolean;
  witnesses: Array<[string, string]>;
  /**
   * The doubt is about a swing (see `buildEffectSlots`): `declared` is the
   * recessive sign, and the dominant one, opposite to it, is equally in
   * question.
   */
  swing?: true;
}

/** An animal whose readings conflict with an otherwise-agreed magnitude. */
export interface StudyContradiction {
  subjectId: string;
  /** How many dissenting equations this animal took part in. */
  count: number;
  /** Stabled, so the player can settle this by re-reading the animal. */
  stabled: boolean;
}

export interface ValidationReport {
  /** Equations tested, all of which differ at 2+ known slots. */
  tested: number;
  /** Equations whose predicted difference matched the observed one. */
  exact: number;
  /**
   * The same score over equations whose *both* animals are stabled.
   *
   * This is the figure to trust. The headline score is computed over
   * readings nobody can confirm, so a shortfall in it is ambiguous — bad
   * data and a bad model look identical. Restricted to animals the player
   * can re-read, a shortfall is a claim they can go and falsify, and a
   * clean score is evidence the model holds rather than a hope.
   */
  stabledTested: number;
  stabledExact: number;
  /**
   * Animals that appear in failing predictions, worst first.
   *
   * The model forbids disagreement, so a failed prediction is not noise to
   * tolerate — it names two animals, one of which is almost certainly
   * mis-recorded. Without this the score says only *that* the corpus is
   * imperfect; these say *who*, which is the only form of it anyone can act
   * on.
   */
  suspects: ValidationSuspect[];
}

/**
 * An animal implicated in failing predictions.
 *
 * The distinguishing evidence is `offset`. One mis-typed attribute shifts
 * that animal's value by a constant, so every equation it appears in is
 * wrong by the *same amount* — measured on the live corpus, the large error
 * clusters trace to a single animal at 100%. An animal whose failures are
 * scattered across many different offsets is a different problem, most
 * likely an ordinary participant in someone else's bad pairing.
 */
export interface ValidationSuspect {
  subjectId: string;
  /** Failing predictions this animal takes part in. */
  failures: number;
  /** The error this animal is most often wrong by. */
  offset: number;
  /** Share of its failures at that offset; near 1 means one bad reading. */
  offsetShare: number;
  /**
   * Every error size seen, and how often — `[error, count]` pairs.
   *
   * Carried so that pooling across attributes can recompute `offset` and
   * `offsetShare` from the whole picture. Taking one attribute's share and
   * pairing it with a total counted across all of them would report, say,
   * 100% agreement over 4 failures while quietly summing 7.
   */
  offsets: Array<[number, number]>;
}

/**
 * A pinned value the player's own animals contradict.
 *
 * For a gene effect, every within-breed pair whose other slots are all known
 * once the solve is done reads a value for it: single-difference pairs
 * directly, wider ones with the rest substituted. For a breed's base, every
 * animal whose slots are all known reads one: its reading minus their sum.
 * A dispute is filed when the readings against the pinned value outweigh
 * those for it.
 */
export interface PinnedDispute {
  /** The gene, or `''` for a base. */
  gene: string;
  expression: Expression;
  attribute: string;
  /** The value pinned from outside the corpus (a swing's gap on its recessive slot, a base as its absolute value). */
  pinned: number;
  /** What most of the readings against it give instead. */
  observed: number;
  /**
   * Readings giving `observed`, and readings giving anything else (the
   * pinned value included): pairs for a gene effect, animals for a base.
   */
  support: number;
  dissent: number;
  swing?: true;
  /** A breed's base rather than a gene effect; `breed` names the baseline group. */
  base?: true;
  breed?: string;
}

export interface AttributeStudy {
  attribute: string;
  /** Unknowns in scope for this attribute across every breed present. */
  slots: number;
  /**
   * What the corpus entailed. Slots pinned through `StudyOptions.pinned` are
   * not re-derived and so never appear here; `pinned` counts them.
   */
  findings: StudyFinding[];
  /** Slots of this attribute whose value was pinned rather than solved. */
  pinned: number;
  /** Pinned values the corpus's single-difference pairs contradict. */
  pinnedDisputes: PinnedDispute[];
  contradictions: StudyContradiction[];
  /** Declared effects the corpus disputes, most-supported first. */
  geneDoubts: GeneDoubt[];
  validation: ValidationReport;
  /** Subjects that contributed at least one equation. */
  contributors: number;
  baselines: AttributeBaselines;
}

export interface StudyOptions {
  /**
   * Widest pair difference to turn into an equation. Pairs beyond this are
   * ignored: they are plentiful but each carries many unknowns, so they
   * cost quadratic time and almost never resolve. 6 spans every difference
   * substitution has been observed to close.
   */
  maxDistance?: number;
  /**
   * Slots the player has checked in the game and found correctly declared,
   * as `slotKey`s.
   *
   * A doubt names two possible culprits — the hand-entered gene table, or an
   * animal's recorded attributes — and the engine cannot tell them apart.
   * Only a trip into the game can. When the player comes back and says the
   * declaration stands, the disagreement has to be the animals', so the slot
   * stops being re-recommended and every animal behind the dispute is named
   * in `contradictions` instead.
   *
   * Confirming does not publish a magnitude. The arithmetic still disagrees
   * with the declaration; what changed is who is at fault, not what the
   * corpus entails.
   */
  confirmedSlots?: ReadonlySet<string>;
  /**
   * Pair animals one by one in the cross rounds, as before #542, instead of
   * pairing groups. Every result except the witnesses shown is the same either
   * way; this exists so tests can check that.
   */
  pairByAnimal?: boolean;
  /**
   * Values known from outside this corpus, taken as solved from the start
   * rather than re-derived: the published gene impacts.
   *
   * `slots` maps a `slotKey` to its magnitude, a swing to its gap on the
   * recessive key, exactly as a finding states it. Substitution, the joint
   * solve and the cross rounds all use them, so each one removes an unknown
   * from every equation it appears in.
   *
   * `bases` maps an attribute and a baseline group (`${attribute}\u0000${breed}`)
   * to an exact base, with the swing genes folded into it. Where both a
   * pool and the reference pool have one, their difference pins the pool's
   * base gap, so cross-breed pairs start with one unknown fewer. A base whose
   * folded genes differ from this study's swings is ignored: it was measured
   * on another set of declarations.
   */
  pinned?: {
    slots: ReadonlyMap<string, number>;
    bases?: ReadonlyMap<string, { value: number; folded: readonly string[] }>;
  };
}

/**
 * Whether the pairs behind a doubt need more than one bad animal to explain.
 *
 * A doubt sends the player into the game to check a gene, so a false one
 * costs them a trip. Counting *pairs* does not protect against that: three
 * sound animals and one mis-typed one produce three pairs that all agree on
 * the same wrong magnitude, with no dissent at all. What matters is whether
 * a single animal could be behind the lot — so intersect the pairs, and
 * accept the doubt only when nothing is common to all of them.
 *
 * That subsumes any minimum count: a single pair always has both its
 * animals in common with itself, so one equation can never raise a doubt.
 *
 * The cost is real — a genuinely mis-entered gene witnessed only through
 * one animal stays hidden until the corpus grows. A panel that cries wolf
 * at small corpus sizes is one the player learns to ignore, which is worse.
 *
 * `unstable` is exempt: it already requires dissent no single animal
 * accounts for, which is this same test by another route.
 */
function needsTwoMistakes(votes: readonly Vote[]): boolean {
  if (votes.length === 0) return false;
  let common: Set<string> | null = null;
  for (const vote of votes) {
    // An animal is in every one of a vote's pairs exactly when it is in as
    // many pairs as the vote stands for: no pair holds an animal twice.
    const mine = vote.animals.filter(([, count]) => count === vote.weight).map(([id]) => id);
    if (common === null) {
      common = new Set(mine);
    } else {
      const keep = new Set(mine);
      for (const id of [...common]) if (!keep.has(id)) common.delete(id);
    }
    if (common.size === 0) return true;
  }
  return (common?.size ?? 0) === 0;
}

const DEFAULT_MAX_DISTANCE = 6;

/**
 * A breed's base gap travels through the solver as an ordinary slot, so it
 * is tallied, substituted and jointly solved exactly as a gene effect is. The
 * `@` keeps it out of the gene namespace; `findings` filters it back out.
 */
const BASE_SLOT_GENE = '@base';
const BASE_SLOT_PREFIX = `${BASE_SLOT_GENE}:`;
const isBaseSlot = (key: string): boolean => key.startsWith(BASE_SLOT_PREFIX);

function distinctAnimals(votes: readonly Vote[]): number {
  const seen = new Set<string>();
  for (const vote of votes) for (const [id] of vote.animals) seen.add(id);
  return seen.size;
}
/** Witness pairs retained per finding. Kept small; this is for display. */
const MAX_WITNESSES = 3;

/**
 * The first `MAX_WITNESSES` distinct pairs behind some votes, for display.
 *
 * A group pair samples its members without knowing which of their pairs an
 * earlier vote already holds, so two votes can show the same pair.
 */
function witnessesOf(votes: readonly Vote[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const vote of votes)
    for (const pair of vote.sample) {
      if (out.length === MAX_WITNESSES) return out;
      const key = `${pair[0]}\u0000${pair[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([pair[0], pair[1]]);
    }
  return out;
}

/** Stable key for a slot. */
export function slotKey(slot: Pick<EffectSlot, 'gene' | 'expression'>): string {
  return `${slot.gene}:${slot.expression}`;
}

/**
 * Derive every unknown from the gene reference data.
 *
 * A locus contributes up to two slots — its dominant and its recessive
 * effect are unrelated quantities and may even land on different
 * attributes, so they are never solved as one.
 *
 * Except when both land on the *same* attribute with opposite signs
 * (`Enthusiasm-` / `Enthusiasm+`). Every revealed locus expresses exactly
 * one of its two effects, so such a gene adds `−a` or `+b` and nothing else:
 * `base + b − (a+b)·[dominant]`. Differences only ever see `a+b`, and how
 * it splits is indistinguishable from moving `b` into the base. As two
 * slots they always appear together, so neither is ever the sole unknown
 * and every pair differing at the locus is stuck. They are solved instead
 * as one recessive slot worth the swing `a+b`, with the dominant effect
 * folded into the base. A same-sign pair has the same problem, but its
 * swing has no declared sign to test, so it is left as two slots.
 *
 * Both declared effects are at least one point each, so a swing is at least
 * two: a gap of one is as much a contradiction of the declarations as a gap
 * of the wrong sign.
 */
export function buildEffectSlots(effectsDB: Record<string, GeneEffectData>): EffectSlot[] {
  const slots: EffectSlot[] = [];
  for (const [gene, data] of Object.entries(effectsDB)) {
    const dominant = parseEffect(data.effectDominant);
    const recessive = parseEffect(data.effectRecessive);
    if (recessive && isSwingGene(dominant, recessive)) {
      slots.push({
        gene,
        expression: 'recessive',
        attribute: recessive.attribute,
        sign: recessive.sign === '+' ? 1 : -1,
        breed: data.breed ?? '',
        swing: true,
      });
      continue;
    }
    for (const [expression, raw] of [
      ['dominant', data.effectDominant],
      ['recessive', data.effectRecessive],
    ] as Array<[Expression, string]>) {
      const parsed = parseEffect(raw);
      if (!parsed) continue;
      slots.push({
        gene,
        expression,
        attribute: parsed.attribute,
        sign: parsed.sign === '+' ? 1 : -1,
        breed: data.breed ?? '',
      });
    }
  }
  return slots;
}

/** Group slots by attribute so each attribute is solved on its own. */
export function slotsByAttribute(slots: readonly EffectSlot[]): Map<string, EffectSlot[]> {
  const out = new Map<string, EffectSlot[]>();
  for (const slot of slots) {
    const list = out.get(slot.attribute);
    if (list) list.push(slot);
    else out.set(slot.attribute, [slot]);
  }
  return out;
}

/** Whether `state` expresses `expression`. A mixed `x` expresses as dominant. */
function expresses(state: string | undefined, expression: Expression): boolean {
  if (expression === 'recessive') return state === 'R';
  return state === 'D' || state === 'x';
}

/**
 * Slots a subject has switched on for one attribute.
 *
 * Returns null when any relevant locus is unrevealed: a `?` is study-time
 * visibility, not a known-absent allele, so its contribution is an extra
 * unknown that would silently corrupt the equation. Such a subject sits
 * out this attribute — and only this one, since its other projections may
 * still be fully revealed.
 */
export function activeSlots(subject: StudySubject, attributeSlots: readonly EffectSlot[]): Set<string> | null {
  const active = new Set<string>();
  for (const slot of attributeSlots) {
    if (slot.breed && slot.breed !== subject.breed) continue;
    const state = subject.genes[slot.gene];
    if (state === undefined || state === '?') return null;
    if (expresses(state, slot.expression)) active.add(slotKey(slot));
  }
  return active;
}

/**
 * One attribute's slots, numbered so a slot set can be a bitset.
 *
 * The solver compares slot sets constantly — every candidate pair, every
 * round — and asks one question of each comparison: how many slots differ?
 * As `Set`s that is a walk over both sets; as bitsets it is an XOR and a bit
 * count over a few words. Only the comparisons change: equations still carry
 * slot keys, so everything downstream reads exactly what it did.
 *
 * Numbered in the order a subject's active set is built (the attribute's
 * slots, then the breed base slots), so walking set bits in ascending order
 * yields terms in the same order the set walk did.
 */
interface SlotIndex {
  keys: string[];
  index: Map<string, number>;
  words: number;
}

function indexSlots(keys: readonly string[]): SlotIndex {
  const unique = [...new Set(keys)];
  return {
    keys: unique,
    index: new Map(unique.map((k, i) => [k, i])),
    words: Math.max(1, Math.ceil(unique.length / 32)),
  };
}

function toBits(keys: Iterable<string>, slots: SlotIndex): Uint32Array {
  const bits = new Uint32Array(slots.words);
  for (const key of keys) {
    const i = slots.index.get(key) as number;
    bits[i >>> 5] |= 1 << (i & 31);
  }
  return bits;
}

function popcount(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Slots in exactly one of the two sets, or `limit + 1` once it passes `limit`. */
function differing(a: Uint32Array, b: Uint32Array, limit: number): number {
  let count = 0;
  for (let w = 0; w < a.length; w++) {
    count += popcount(a[w] ^ b[w]);
    if (count > limit) return limit + 1;
  }
  return count;
}

/** The difference equation's terms: `+1` for slots only in `a`, then `-1` for slots only in `b`. */
function termsBetween(a: Uint32Array, b: Uint32Array, slots: SlotIndex): Map<string, 1 | -1> {
  const terms = new Map<string, 1 | -1>();
  for (const [from, other, sign] of [
    [a, b, 1],
    [b, a, -1],
  ] as const) {
    for (let w = 0; w < from.length; w++) {
      let only = from[w] & ~other[w];
      while (only !== 0) {
        const bit = only & -only;
        terms.set(slots.keys[(w << 5) + (31 - Math.clz32(bit))], sign);
        only ^= bit;
      }
    }
  }
  return terms;
}

/**
 * Exact rational arithmetic, on `BigInt` so nothing rounds.
 *
 * Integrality is this module's correctness check — a determined slot that
 * lands on a fraction is proof of a mis-recorded animal — so computing it in
 * floating point would undermine the one thing it exists to establish. The
 * systems are a few hundred rows with ±1 starting coefficients, so exactness
 * is cheap here.
 */
interface Frac {
  n: bigint;
  /** Always positive, and the fraction is always reduced. */
  d: bigint;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) [x, y] = [y, x % y];
  return x;
}

function frac(n: bigint, d: bigint = 1n): Frac {
  if (d === 0n) throw new Error('frac: zero denominator');
  const sign = d < 0n ? -1n : 1n;
  const nn = n * sign;
  const dd = d * sign;
  const g = gcd(nn, dd) || 1n;
  return { n: nn / g, d: dd / g };
}

const fSub = (a: Frac, b: Frac): Frac => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const fMul = (a: Frac, b: Frac): Frac => frac(a.n * b.n, a.d * b.d);
const fDiv = (a: Frac, b: Frac): Frac => frac(a.n * b.d, a.d * b.n);
const fIsZero = (a: Frac): boolean => a.n === 0n;
const fIsInteger = (a: Frac): boolean => a.d === 1n;

/**
 * The evidence one equation contributes to a tally.
 *
 * A first-pass equation is one pair of animals. A cross-round equation is a
 * pair of *groups* — animals with the same unknown slots and the same residual
 * write the same equation against any other animal, so one equation stands
 * for every pair between the two groups that was not built before (#542).
 * Each such pair is still one vote: `weight` keeps support and dissent exact,
 * and the per-animal counts keep blame exact, without building the pairs.
 */
interface Vote {
  /** The equation's id, so a derived finding can mark it consumed. */
  equation: number;
  /** Animal pairs it stands for: 1 for a pair, more for a group pair. */
  weight: number;
  /** Of those, the pairs whose animals are both stabled. */
  stabledWeight: number;
  /** Per animal, how many of those pairs it is in. */
  animals: ReadonlyArray<readonly [string, number]>;
  /** Pairs to show as witnesses: the pair itself, or members of the two groups. */
  sample: ReadonlyArray<readonly [string, string]>;
}

/** A difference equation: `Σ coefficient × magnitude = delta`. */
interface Equation {
  /** Slot key to +1 (present in the left subject) or -1 (in the right). */
  terms: Map<string, 1 | -1>;
  delta: number;
  vote: Vote;
}

/** The vote of a single pair of animals. */
function pairVote(equation: number, a: Observation, b: Observation): Vote {
  return {
    equation,
    weight: 1,
    stabledWeight: a.subject.stabled === true && b.subject.stabled === true ? 1 : 0,
    animals: [
      [a.subject.id, 1],
      [b.subject.id, 1],
    ],
    sample: [[a.subject.id, b.subject.id]],
  };
}

interface Observation {
  subject: StudySubject;
  active: Set<string>;
  value: number;
  /** `active` as a bitset over the attribute's `SlotIndex`. */
  bits: Uint32Array;
  /** Position in the pooled observations, which numbers every pair. */
  at: number;
}

/**
 * An observation is usable only if the reading is a measurement.
 *
 * A value at the floor or the ceiling has been clamped, so it reports a
 * bound rather than a sum and cannot be differenced into an equality.
 * Those subjects are dropped here; a later tier can reintroduce them as
 * inequalities.
 */
function isMeasured(value: number | undefined): value is number {
  // Integral too: the game displays whole numbers, so a fractional reading is
  // a corrupt record rather than a measurement. Nothing produces one today —
  // both subject sources only check `typeof value === 'number'` — but a
  // single such row would otherwise reach the exact-arithmetic solver, where
  // it is not merely useless but fatal to the whole study.
  return value !== undefined && Number.isInteger(value) && value > ATTRIBUTE_FLOOR && value < ATTRIBUTE_CEILING;
}

/**
 * First-pass equations within one breed, one per pair of animals. `built`
 * receives each pair as positions in the pooled observations, so the cross
 * rounds can tell which pairs already have an equation.
 */
function buildEquations(
  observations: readonly Observation[],
  maxDistance: number,
  slots: SlotIndex,
  nextId: () => number,
  built: Array<readonly [number, number]>,
  settled: Uint8Array | null = null,
): Equation[] {
  const equations: Equation[] = [];
  for (let i = 0; i < observations.length; i++) {
    const a = observations[i];
    const aSettled = settled !== null && settled[a.at] === 1;
    for (let j = i + 1; j < observations.length; j++) {
      const b = observations[j];
      // Two animals the pinned values already explain: their equation has
      // no unknown and holds by construction, so it could only re-check them.
      if (aSettled && settled[b.at] === 1) continue;
      // The equation's size is the number of slots the two differ in, so the
      // bit count decides the pair before any terms are built.
      const distance = differing(a.bits, b.bits, maxDistance);
      if (distance === 0 || distance > maxDistance) continue;
      equations.push({
        terms: termsBetween(a.bits, b.bits, slots),
        delta: a.value - b.value,
        vote: pairVote(nextId(), a, b),
      });
      built.push([a.at, b.at]);
    }
  }
  return equations;
}

/**
 * Animals whose reading the pinned values explain exactly, by position in
 * the pooled observations; null when nothing is pinned.
 *
 * An animal is settled when every slot it carries is pinned, its baseline
 * group's base is pinned (against the same folded swing genes), and the sum
 * of those is its reading. Any pair of two such animals writes an equation
 * with nothing unknown that the pinned values already satisfy: it can
 * neither find a magnitude nor dispute one, so the first pass skips it. A
 * pair with one unsettled animal is still built, so a new or misread animal
 * is checked against every settled one.
 */
/**
 * A baseline group's pinned absolute base, by group name; `undefined` where
 * none is pinned or the pinned one folds a different set of swing genes
 * from this study's, so was measured on other declarations.
 */
function pinnedBaseLookup(
  attribute: string,
  attributeSlots: readonly EffectSlot[],
  pinned: StudyOptions['pinned'],
): (group: string) => number | undefined {
  const folded = attributeSlots
    .filter((slot) => slot.swing)
    .map((slot) => slot.gene)
    .sort();
  const baseOf = new Map<string, number | undefined>();
  return (group) => {
    if (baseOf.has(group)) return baseOf.get(group);
    const entry = pinned?.bases?.get(`${attribute}\u0000${group}`);
    const theirs = entry ? [...entry.folded].sort() : [];
    const value =
      entry && theirs.length === folded.length && theirs.every((g, i) => g === folded[i]) ? entry.value : undefined;
    baseOf.set(group, value);
    return value;
  };
}

function settledObservations(
  observations: readonly Observation[],
  attribute: string,
  attributeSlots: readonly EffectSlot[],
  pinned: StudyOptions['pinned'],
): Uint8Array | null {
  if (!pinned?.bases || pinned.slots.size === 0) return null;
  const absoluteBase = pinnedBaseLookup(attribute, attributeSlots, pinned);
  const settled = new Uint8Array(observations.length);
  for (const o of observations) {
    let sum = absoluteBase(o.subject.baselineGroup ?? o.subject.breed);
    if (sum === undefined) continue;
    for (const key of o.active) {
      const magnitude = pinned.slots.get(key);
      if (magnitude === undefined) {
        sum = undefined;
        break;
      }
      sum += magnitude;
    }
    if (sum === o.value) settled[o.at] = 1;
  }
  return settled;
}

/**
 * Pairs worth adding once some magnitudes are known.
 *
 * The first pass caps a pair at `maxDistance` *raw* slots, because each
 * one is an unknown. Once magnitudes are solved that is the wrong measure:
 * a known slot is just a number to subtract. So this measures a pair by what
 * is still unknown in it, and builds the equation with the known part already
 * subtracted — the same equation, substituted early. A pair far apart on raw
 * slots can then be as useful as a single-difference one.
 *
 * Every animal outside the reference breed also carries its breed's base
 * slot. Within a breed the two cancel; across breeds they leave the gap as
 * one more unknown. That is what lets animals of different breeds be
 * compared at all: the gap is solved like any other slot, and until it is,
 * a cross-breed pair constrains nothing it does not also constrain the gap by.
 *
 * Pairs already built, and pairs with nothing unknown left, are skipped. The
 * latter would only re-test published findings, and there are far too many.
 *
 * **Pairs groups, not animals (#542).** Animals with the same unknown slots
 * and the same residual write the same equation against anyone, so they are
 * grouped and one equation is built per pair of groups, weighted by the pairs
 * it stands for. On the live corpus that is about 1.6k group pairs where the
 * animals made 680k. Groups only ever merge from one round to the next: the
 * members share their unknown slots, so a newly solved slot changes every
 * member's residual by the same amount. That is what lets "already built" be
 * counted per animal and per group rather than per pair — `builtTo[i]` maps a
 * group to how many of its members animal `i` already has an equation with.
 *
 * Returns the next round's equations for the magnitudes solved so far.
 */
function crossRounds(
  observations: readonly Observation[],
  firstPass: ReadonlyArray<readonly [number, number]>,
  maxDistance: number,
  baseSlotOf: (pool: string) => string | null,
  slots: SlotIndex,
  nextId: () => number,
  pairByAnimal = false,
): (solved: ReadonlyMap<string, StudyFinding>) => Equation[] {
  /** The previous round's group of each observation, or null before the first round. */
  let groupOf: Int32Array | null = null;
  /** Per observation: group → pairs with that group's members already built. */
  let builtTo: Array<Map<number, number>> = [];
  /** Per observation: group → of those, the pairs with stabled members. */
  let builtStabled: Array<Map<number, number>> = [];

  const add = (map: Map<number, number>, key: number, n: number): void => {
    map.set(key, (map.get(key) ?? 0) + n);
  };

  return (solved) => {
    const solvedBits = toBits(
      [...solved.keys()].filter((key) => slots.index.has(key)),
      slots,
    );

    interface Group {
      unknown: Uint32Array;
      value: number;
      members: number[];
      stabled: number;
    }
    const groups: Group[] = [];
    const byKey = new Map<string, number>();
    const nextGroupOf = new Int32Array(observations.length);
    for (const o of observations) {
      let value = o.value;
      const base = baseSlotOf(o.subject.breed);
      const withBase = base ? toBits([base], slots) : null;
      const unknown = new Uint32Array(slots.words);
      for (let w = 0; w < unknown.length; w++) unknown[w] = (o.bits[w] | (withBase ? withBase[w] : 0)) & ~solvedBits[w];
      for (const key of base ? [...o.active, base] : o.active) {
        const known = solved.get(key);
        if (known) value -= known.magnitude;
      }
      const key = pairByAnimal ? String(o.at) : `${unknown.join(',')}|${value}`;
      let g = byKey.get(key);
      if (g === undefined) {
        g = groups.length;
        byKey.set(key, g);
        groups.push({ unknown, value, members: [], stabled: 0 });
      }
      groups[g].members.push(o.at);
      if (o.subject.stabled === true) groups[g].stabled++;
      nextGroupOf[o.at] = g;
    }

    if (groupOf === null) {
      builtTo = observations.map(() => new Map());
      builtStabled = observations.map(() => new Map());
      for (const [a, b] of firstPass) {
        add(builtTo[a], nextGroupOf[b], 1);
        add(builtTo[b], nextGroupOf[a], 1);
        if (observations[b].subject.stabled === true) add(builtStabled[a], nextGroupOf[b], 1);
        if (observations[a].subject.stabled === true) add(builtStabled[b], nextGroupOf[a], 1);
      }
    } else {
      // Every member of an old group lands in the same new group, so the
      // old group's number names exactly one new one.
      const renumber = new Int32Array(Math.max(...groupOf) + 1);
      for (let i = 0; i < observations.length; i++) renumber[groupOf[i]] = nextGroupOf[i];
      const remap = (map: Map<number, number>): Map<number, number> => {
        const out = new Map<number, number>();
        for (const [g, n] of map) add(out, renumber[g], n);
        return out;
      };
      builtTo = builtTo.map(remap);
      builtStabled = builtStabled.map(remap);
    }
    groupOf = nextGroupOf;

    const equations: Equation[] = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const left = groups[gi];
      for (let gj = gi + 1; gj < groups.length; gj++) {
        const right = groups[gj];
        const distance = differing(left.unknown, right.unknown, maxDistance);
        if (distance === 0 || distance > maxDistance) continue;

        // The pairs between the two groups that have no equation yet, per
        // animal on each side; their sum from either side is the weight.
        const animals: Array<[string, number]> = [];
        let weight = 0;
        let stabledWeight = 0;
        const pickedLeft: number[] = [];
        const pickedRight: number[] = [];
        for (const a of left.members) {
          const n = right.members.length - (builtTo[a].get(gj) ?? 0);
          if (n === 0) continue;
          weight += n;
          animals.push([observations[a].subject.id, n]);
          if (observations[a].subject.stabled === true) stabledWeight += right.stabled - (builtStabled[a].get(gj) ?? 0);
          if (pickedLeft.length < MAX_WITNESSES) pickedLeft.push(a);
        }
        if (weight === 0) continue;
        for (const b of right.members) {
          const n = left.members.length - (builtTo[b].get(gi) ?? 0);
          if (n === 0) continue;
          animals.push([observations[b].subject.id, n]);
          if (pickedRight.length < MAX_WITNESSES) pickedRight.push(b);
        }

        // Witnesses, oriented as a pair-by-pair pass would have written them.
        const sample: Array<[string, string]> = [];
        for (const a of pickedLeft)
          for (const b of pickedRight) {
            if (sample.length === MAX_WITNESSES) break;
            const [first, second] = a < b ? [a, b] : [b, a];
            sample.push([observations[first].subject.id, observations[second].subject.id]);
          }

        equations.push({
          terms: termsBetween(left.unknown, right.unknown, slots),
          delta: left.value - right.value,
          vote: { equation: nextId(), weight, stabledWeight, animals, sample },
        });
        for (const a of left.members) {
          builtTo[a].set(gj, right.members.length);
          builtStabled[a].set(gj, right.stabled);
        }
        for (const b of right.members) {
          builtTo[b].set(gi, left.members.length);
          builtStabled[b].set(gi, left.stabled);
        }
      }
    }
    return equations;
  };
}

/** Candidate magnitudes for one slot, with the votes that implied each. */
type Tally = Map<number, Vote[]>;

function tallyFor(map: Map<string, Tally>, key: string): Tally {
  let tally = map.get(key);
  if (!tally) {
    tally = new Map();
    map.set(key, tally);
  }
  return tally;
}

function record(tally: Tally, magnitude: number, vote: Vote): void {
  const list = tally.get(magnitude);
  if (list) list.push(vote);
  else tally.set(magnitude, [vote]);
}

/** Animal pairs behind some votes. */
const weightOf = (votes: readonly Vote[]): number => votes.reduce((sum, vote) => sum + vote.weight, 0);

/**
 * The value with strictly the most backing.
 *
 * `tied` when nothing leads outright. There is no sensible tie-break: with
 * two values on two equations each, picking either publishes a coin-flip
 * as a finding, and that value then feeds substitution and validation as
 * though it were known. The corpus simply has not settled the slot.
 */
function majority<T>(
  tally: Map<number, readonly T[]>,
  countOf: (items: readonly T[]) => number = (items) => items.length,
): {
  magnitude: number;
  support: number;
  dissent: number;
  tied: boolean;
} {
  let best = 0;
  let bestCount = -1;
  let tied = false;
  let total = 0;
  for (const [magnitude, items] of tally) {
    const count = countOf(items);
    total += count;
    if (count > bestCount) {
      best = magnitude;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) {
      tied = true;
    }
  }
  return { magnitude: best, support: bestCount, dissent: total - bestCount, tied };
}

/**
 * Solve one attribute.
 *
 * Seeds from single-difference pairs, then substitutes to a fixpoint. Each
 * round only accepts slots that are the *sole* remaining unknown in some
 * equation, which is what keeps every finding an entailment rather than an
 * estimate.
 */
export function studyAttribute(
  subjects: readonly StudySubject[],
  attribute: string,
  attributeSlots: readonly EffectSlot[],
  options: StudyOptions = {},
): AttributeStudy {
  const maxDistance = options.maxDistance ?? DEFAULT_MAX_DISTANCE;
  const confirmedSlots = options.confirmedSlots ?? new Set<string>();

  // The first equations cancel the unknown base by pairing within a breed.
  // Pairs across breeds come later, once the gap between the two bases is
  // an unknown the solver can pin — see `crossEquations`.
  const byBreed = new Map<string, Observation[]>();
  for (const subject of subjects) {
    const value = subject.attributes[attribute];
    if (!isMeasured(value)) continue;
    const active = activeSlots(subject, attributeSlots);
    if (!active) continue;
    // `bits` and `at` are filled in once every slot is numbered, below.
    const observation: Observation = { subject, active, value, bits: new Uint32Array(0), at: -1 };
    const list = byBreed.get(subject.breed);
    if (list) list.push(observation);
    else byBreed.set(subject.breed, [observation]);
  }

  // Each breed's base is measured from the breed with the most animals, which
  // has no base slot of its own. Only gaps are observable from differences,
  // so without a fixed point every base slot would move together and none
  // would ever be determined.
  let reference = '';
  let largest = -1;
  for (const [pool, observations] of byBreed)
    if (observations.length > largest) {
      largest = observations.length;
      reference = pool;
    }
  const baseSlotOf = (pool: string): string | null => (pool === reference ? null : `${BASE_SLOT_PREFIX}${pool}`);

  const slotIndex = indexSlots([
    ...attributeSlots.map(slotKey),
    ...[...byBreed.keys()].map(baseSlotOf).filter((key): key is string => key !== null),
  ]);
  // Pooled order is breed by breed, so within a breed it is the order the
  // first pass pairs in: a pair's orientation is the same in both passes.
  const pooled = [...byBreed.values()].flat();
  pooled.forEach((o, at) => {
    o.bits = toBits(o.active, slotIndex);
    o.at = at;
  });
  let equationCount = 0;
  const nextId = (): number => equationCount++;
  const firstPass: Array<readonly [number, number]> = [];
  const equations: Equation[] = [];
  const settled = settledObservations(pooled, attribute, attributeSlots, options.pinned);
  for (const observations of byBreed.values())
    equations.push(...buildEquations(observations, maxDistance, slotIndex, nextId, firstPass, settled));
  // Equations with an unknown left, in `equations` order. Slots are only ever
  // solved, never unsolved, so an equation with none left can never offer a
  // candidate or a row again: the rounds skip it rather than re-walk it.
  // `validate` still reads every equation.
  let pending: Equation[] = [...equations];

  const signOf = new Map<string, 1 | -1>();
  for (const slot of attributeSlots) signOf.set(slotKey(slot), slot.sign);
  const swings = new Set(attributeSlots.filter((slot) => slot.swing).map(slotKey));
  /** The smallest magnitude the declaration allows, in its own direction. */
  const leastOf = (key: string): number => (swings.has(key) ? 2 : 1);

  const solved = new Map<string, StudyFinding>();
  const dissenters = new Map<string, number>();
  const geneDoubts: GeneDoubt[] = [];
  // A doubted slot never reaches `solved`, so without its own record every
  // later substitution round would re-derive it and file the doubt again.
  const doubted = new Set<string>();
  // Equations a derived finding was read off. Within one attribute a pair of
  // subjects yields exactly one equation, so the pair identifies it.
  // `validate` must skip these: the magnitude was computed as the residual
  // of the very equation, so it reproduces that delta by construction and
  // would score a guaranteed hit. Roughly a third of multi-term equations
  // are in this position once substitution has run.
  const consumed = new Set<number>();
  /** Per base slot, the distinct animals behind its published gap. */
  const gapAnimals = new Map<string, number>();
  const stabledIds = new Set<string>();
  for (const observations of byBreed.values())
    for (const o of observations) if (o.subject.stabled) stabledIds.add(o.subject.id);

  /** Distinct animals appearing anywhere in a tally, and whether any pair is checkable. */
  const censusOf = (tally: Tally): { animals: number; checkable: boolean } => {
    const votes = [...tally.values()].flat();
    return { animals: distinctAnimals(votes), checkable: votes.some((vote) => vote.stabledWeight > 0) };
  };

  const doubt = (
    key: string,
    tally: Tally,
    observed: number,
    support: number,
    dissent: number,
    reason: GeneDoubtReason,
  ): void => {
    const declared = signOf.get(key);
    if (declared === undefined || doubted.has(key)) return;
    doubted.add(key);
    const [gene, expression] = key.split(':') as [string, Expression];
    const { animals, checkable } = censusOf(tally);
    geneDoubts.push({
      gene,
      expression,
      attribute,
      declared,
      observed,
      reason,
      support,
      dissent,
      animals,
      checkable,
      witnesses: witnessesOf(tally.get(observed) ?? []),
    });
  };

  const commit = (key: string, tally: Tally, tier: FindingTier, depth: number): void => {
    const { magnitude, support, dissent, tied } = majority(tally, weightOf);
    // Nothing leads: the slot is unresolved, not resolved-to-the-smaller.
    // Reported as `unstable` when the disagreement is broad enough to
    // implicate the declaration, and left open either way so a later round
    // with more equations can still break the tie.
    if (tied) {
      const spread = [...tally.values()].flat();
      if (needsTwoMistakes(spread)) doubt(key, tally, magnitude, support, dissent, 'unstable');
      return;
    }
    // The declared direction is an independent fact about the gene, never an
    // input to the arithmetic — which is what lets it be *tested*. The gene
    // table is hand-entered, so when the animals disagree with it the
    // declaration is a suspect in its own right. No finding is published
    // either way: a slot resting on a declaration we doubt is not knowledge.
    const sign = signOf.get(key);
    if (sign !== undefined && magnitude * sign < leastOf(key)) {
      // No finding either way — a slot resting on a declaration the animals
      // contradict is not knowledge. But only *file* the doubt when more
      // than one bad animal would be needed to fake it.
      //
      // When it is not yet worth filing, the slot is left open rather than
      // suppressed: one early bad pair must not be able to bury a slot that
      // later, cleaner evidence would settle. `doubted` therefore marks only
      // what has actually been reported, so a later round can still reopen
      // this one.
      if (confirmedSlots.has(key)) {
        // The player has been into the game and the declaration stands. The
        // gene is no longer a suspect, so every animal in this dispute is —
        // all of them, not just the minority, because the whole tally
        // contradicts something now known to be true. Still no finding: the
        // arithmetic disagrees with a confirmed fact, so what the corpus
        // entails here is that a record is wrong, not what the gene is worth.
        for (const votes of tally.values())
          for (const vote of votes)
            for (const [id, n] of vote.animals) dissenters.set(id, (dissenters.get(id) ?? 0) + n);
        return;
      }
      if (needsTwoMistakes(tally.get(magnitude) ?? [])) {
        doubt(key, tally, magnitude, support, dissent, magnitude === 0 ? 'no-effect' : 'contradicts-sign');
      }
      return;
    }
    let worstAnimal = 0;
    const blame = new Map<string, number>();
    for (const [value, votes] of tally) {
      if (value === magnitude) continue;
      for (const vote of votes)
        for (const [id, n] of vote.animals) {
          dissenters.set(id, (dissenters.get(id) ?? 0) + n);
          const total = (blame.get(id) ?? 0) + n;
          blame.set(id, total);
          if (total > worstAnimal) worstAnimal = total;
        }
    }
    // One mis-recorded animal turns up in most of the dissent it causes.
    // When no animal does — the disagreement is spread thin — the only
    // thing every dissenting pair shares is this gene's declaration, so it
    // is the declaration that wants checking, not the animals.
    // A confirmed declaration cannot be the thing every dissenting pair has
    // in common, so `unstable` no longer points at it. The blame recorded
    // just above already names the animals.
    if (dissent > 0 && worstAnimal * 2 <= dissent && !confirmedSlots.has(key)) {
      doubt(key, tally, magnitude, support, dissent, 'unstable');
    }
    if (tier === 'derived') for (const votes of tally.values()) for (const vote of votes) consumed.add(vote.equation);
    if (isBaseSlot(key)) gapAnimals.set(key, distinctAnimals(tally.get(magnitude) ?? []));
    const [gene, expression] = key.split(':') as [string, Expression];
    solved.set(key, {
      gene,
      expression,
      attribute,
      magnitude,
      tier,
      depth,
      support,
      dissent,
      witnesses: witnessesOf(tally.get(magnitude) ?? []),
    });
  };

  // Pinned values go in before anything is solved, so every round treats
  // them as known. They are kept out of `findings` (this corpus did not
  // entail them) and are never committed over.
  const pinnedKeys = new Set<string>();
  const pin = (key: string, magnitude: number): void => {
    pinnedKeys.add(key);
    const [gene, expression] = key.split(':') as [string, Expression];
    solved.set(key, {
      gene,
      expression,
      attribute,
      magnitude,
      tier: 'direct',
      depth: 0,
      support: 0,
      dissent: 0,
      witnesses: [],
    });
  };
  if (options.pinned) {
    for (const slot of attributeSlots) {
      const key = slotKey(slot);
      const value = options.pinned.slots.get(key);
      if (value !== undefined) pin(key, value);
    }
    const bases = options.pinned.bases;
    if (bases) {
      const folded = [...swings].map((key) => key.split(':')[0]).sort();
      const baseOf = (pool: string): number | undefined => {
        const entry = bases.get(`${attribute}\u0000${pool}`);
        if (!entry) return undefined;
        const theirs = [...entry.folded].sort();
        return theirs.length === folded.length && theirs.every((g, i) => g === folded[i]) ? entry.value : undefined;
      };
      const referenceBase = baseOf(reference);
      if (referenceBase !== undefined)
        for (const pool of byBreed.keys()) {
          const key = baseSlotOf(pool);
          const value = baseOf(pool);
          if (key !== null && value !== undefined) pin(key, value - referenceBase);
        }
    }
  }
  const direct = new Map<string, Tally>();
  for (const equation of equations) {
    if (equation.terms.size !== 1) continue;
    const [key, coefficient] = [...equation.terms][0];
    record(tallyFor(direct, key), equation.delta * coefficient, equation.vote);
  }
  // A pinned value is taken as true and never committed over; what the
  // corpus reads for it is weighed once the solve is done, below.
  for (const [key, tally] of direct) if (!pinnedKeys.has(key)) commit(key, tally, 'direct', 0);

  /** Substitute to a fixpoint, numbering rounds on from `first`; returns the last round run. */
  const substitute = (first: number): number => {
    let depth = first;
    for (; ; depth++) {
      const candidates = new Map<string, Tally>();
      const stillPending: Equation[] = [];
      for (const equation of pending) {
        let unknown: string | null = null;
        let coefficient: 1 | -1 = 1;
        let residual = equation.delta;
        let solvable = true;
        for (const [key, sign] of equation.terms) {
          const known = solved.get(key);
          if (known) {
            residual -= sign * known.magnitude;
          } else if (unknown === null) {
            unknown = key;
            coefficient = sign;
          } else {
            solvable = false;
            break;
          }
        }
        if (unknown === null) continue;
        stillPending.push(equation);
        if (!solvable) continue;
        record(tallyFor(candidates, unknown), residual * coefficient, equation.vote);
      }
      pending = stillPending;
      let added = 0;
      for (const [key, tally] of candidates) {
        if (solved.has(key) || doubted.has(key)) continue;
        const before = solved.size;
        commit(key, tally, 'derived', depth);
        if (solved.size > before) added++;
      }
      if (added === 0) break;
    }
    return depth;
  };

  // Substitution has gone as far as it can; whatever it left may still be
  // pinned by the equations jointly. Run after the fixpoint rather than
  // instead of it: the fixpoint is what builds the support/dissent tallies
  // that `doubt` and `contradictions` rest on, and a subsystem solve returns
  // one value with no tally and can reproduce none of that.
  const solveJointly = (): void => {
    const subsystem = determinedSlots(pending, solved, slotIndex);
    for (const key of subsystem.consumed) consumed.add(key);
    for (const found of subsystem.found) {
      if (solved.has(found.key) || doubted.has(found.key)) continue;
      const declared = signOf.get(found.key);
      const value = Number(found.value.n) / Number(found.value.d);
      const witnesses = witnessesOf(found.votes);
      /**
       * File a doubt about this slot, unless one bad animal could explain the
       * whole thing — the same guard `commit` applies, because a doubt that
       * sends the player into the game for nothing costs them a trip. The
       * tally has a single entry, so the doubt surface reads the same for a
       * subsystem result as for a disputed one.
       */
      const raise = (reason: GeneDoubtReason): void => {
        // The whole pair list, not the displayed slice: `doubt` counts the
        // distinct animals from this tally and asks whether any pair is
        // stabled, and both decide how the panel ranks the doubt. It truncates
        // for display itself.
        if (needsTwoMistakes(found.votes)) {
          doubt(found.key, new Map([[value, found.votes]]), value, found.support, 0, reason);
        }
      };

      // The three gates, each a check this engine already believes in.
      if (!fIsInteger(found.value)) {
        // Determined, but to a fraction — impossible for an integral game, so
        // an animal in this subsystem is mis-recorded. Only this tier can see
        // it, because only this tier combines enough equations to notice.
        raise('non-integer');
        continue;
      }
      const magnitude = Number(found.value.n);
      // Two breeds sharing a base is a finding, not a missing effect.
      if (magnitude === 0 && !isBaseSlot(found.key)) {
        raise('no-effect');
        continue;
      }
      if (declared !== undefined && magnitude * declared < leastOf(found.key)) {
        raise('contradicts-sign');
        continue;
      }

      const [gene, expression] = found.key.split(':') as [string, Expression];
      solved.set(found.key, {
        gene,
        expression,
        attribute,
        magnitude,
        tier: 'system',
        depth: 0,
        support: found.support,
        // An inconsistent subsystem publishes nothing at all rather than a
        // majority, so a published one has nothing dissenting from it.
        dissent: 0,
        witnesses,
      });
      if (isBaseSlot(found.key)) gapAnimals.set(found.key, distinctAnimals(found.votes));
    }
  };

  const blameAnimals = (animals: Iterable<readonly [string, number]>): void => {
    for (const [id, n] of animals) dissenters.set(id, (dissenters.get(id) ?? 0) + n);
  };

  /**
   * Weigh every pinned value against what the corpus reads for it, once the
   * solve is done.
   *
   * A pinned value is taken as true, as a confirmed declaration is: readings
   * against it are the animals' fault, so they are blamed (an animal can be
   * blamed here and by `commit` for the same pair), and the solve
   * goes on using it. The disagreement is still reported, because the pinned
   * value can be the wrong one, and only the player can check.
   *
   * A gene effect is read off every within-breed equation whose other terms
   * are all known: single-difference pairs directly, wider ones with the
   * rest substituted. Cross-breed equations are built with every known slot
   * already subtracted, the pinned ones included, so they never name one;
   * a base is read instead off each animal whose slots are all known, as its
   * reading minus their sum. Equations a derived finding was read off are
   * left out, as `validate` leaves them out: they agree by construction.
   *
   * The same doubts `commit` files run on a pinned gene effect: a majority
   * reading against the declared sign, and dissent too spread out for one
   * animal to explain.
   */
  const checkPinned = (): PinnedDispute[] => {
    const disputes: PinnedDispute[] = [];
    const readings = new Map<string, Tally>();
    for (const equation of equations) {
      if (consumed.has(equation.vote.equation)) continue;
      let sum = 0;
      let pinnedTerms = 0;
      let complete = true;
      for (const [key, sign] of equation.terms) {
        const known = solved.get(key);
        if (!known) {
          complete = false;
          break;
        }
        sum += sign * known.magnitude;
        if (pinnedKeys.has(key)) pinnedTerms++;
      }
      if (!complete || pinnedTerms === 0) continue;
      for (const [key, sign] of equation.terms) {
        if (!pinnedKeys.has(key) || isBaseSlot(key)) continue;
        const own = solved.get(key)?.magnitude ?? 0;
        record(tallyFor(readings, key), (equation.delta - (sum - sign * own)) * sign, equation.vote);
      }
      // Every term known and the sum still off: with the pinned values
      // taken as true, the pair's animals are the suspects.
      if (equation.delta !== sum) blameAnimals(equation.vote.animals);
    }

    for (const [key, tally] of readings) {
      const value = solved.get(key)?.magnitude ?? 0;
      const forWeight = weightOf(tally.get(value) ?? []);
      let against = 0;
      let observed = value;
      let observedWeight = 0;
      let worstAnimal = 0;
      const perAnimal = new Map<string, number>();
      for (const [read, votes] of [...tally].sort(([a], [b]) => a - b)) {
        if (read === value) continue;
        const weight = weightOf(votes);
        against += weight;
        if (weight > observedWeight) {
          observed = read;
          observedWeight = weight;
        }
        for (const vote of votes)
          for (const [id, n] of vote.animals) {
            const total = (perAnimal.get(id) ?? 0) + n;
            perAnimal.set(id, total);
            if (total > worstAnimal) worstAnimal = total;
          }
      }
      if (!confirmedSlots.has(key)) {
        const sign = signOf.get(key);
        const lead = majority(tally, weightOf);
        if (
          !lead.tied &&
          sign !== undefined &&
          lead.magnitude * sign < leastOf(key) &&
          needsTwoMistakes(tally.get(lead.magnitude) ?? [])
        ) {
          doubt(
            key,
            tally,
            lead.magnitude,
            lead.support,
            lead.dissent,
            lead.magnitude === 0 ? 'no-effect' : 'contradicts-sign',
          );
        } else if (against > 0 && worstAnimal * 2 <= against) {
          doubt(key, tally, value, forWeight, against, 'unstable');
        }
      }
      if (against <= forWeight) continue;
      const [gene, expression] = key.split(':') as [string, Expression];
      disputes.push({
        gene,
        expression,
        attribute,
        pinned: value,
        observed,
        support: observedWeight,
        dissent: forWeight + against - observedWeight,
        ...(swings.has(key) ? { swing: true as const } : {}),
      });
    }

    // Bases, per baseline group, from animals whose every slot is known.
    const absoluteBase = pinnedBaseLookup(attribute, attributeSlots, options.pinned);
    const baseReadings = new Map<string, Map<number, string[]>>();
    for (const o of pooled) {
      const group = o.subject.baselineGroup ?? o.subject.breed;
      if (absoluteBase(group) === undefined) continue;
      let sum = 0;
      let complete = true;
      for (const key of o.active) {
        const known = solved.get(key);
        if (!known) {
          complete = false;
          break;
        }
        sum += known.magnitude;
      }
      if (!complete) continue;
      const byValue = baseReadings.get(group) ?? new Map<number, string[]>();
      const read = o.value - sum;
      byValue.set(read, [...(byValue.get(read) ?? []), o.subject.id]);
      baseReadings.set(group, byValue);
    }
    for (const [group, byValue] of baseReadings) {
      const value = absoluteBase(group) ?? 0;
      const forCount = byValue.get(value)?.length ?? 0;
      let against = 0;
      let observed = value;
      let observedCount = 0;
      for (const [read, ids] of [...byValue].sort(([a], [b]) => a - b)) {
        if (read === value) continue;
        against += ids.length;
        blameAnimals(ids.map((id) => [id, 1] as const));
        if (ids.length > observedCount) {
          observed = read;
          observedCount = ids.length;
        }
      }
      // Two animals at least: one mis-recorded animal must not be able to
      // put a published base in doubt.
      if (against <= forCount || against < 2) continue;
      disputes.push({
        gene: '',
        expression: 'dominant',
        attribute,
        pinned: value,
        observed,
        support: observedCount,
        dissent: forCount + against - observedCount,
        base: true,
        breed: group,
      });
    }
    return disputes;
  };

  let depth = substitute(1);
  solveJointly();

  // Cross-breed rounds. Each one pairs animals whose difference, after
  // substituting everything known so far, has few enough unknowns — across
  // breeds, with the base gap as one of them, and within a breed for pairs
  // too far apart on raw slots for the first pass. New findings shrink every
  // animal's unknowns, so a later round can reach pairs an earlier one could
  // not; stop when a round adds nothing. No round cap: every round that
  // continues has solved at least one more of finitely many slots, so the
  // loop ends, and a cap could only drop findings a longer chain entails.
  const nextRound = crossRounds(pooled, firstPass, maxDistance, baseSlotOf, slotIndex, nextId, options.pairByAnimal);
  for (;;) {
    const extra = nextRound(solved);
    if (extra.length === 0) break;
    for (const equation of extra) {
      equations.push(equation);
      pending.push(equation);
    }
    const before = solved.size;
    depth = substitute(depth + 1);
    solveJointly();
    if (solved.size === before) break;
  }

  const pinnedDisputes = options.pinned ? checkPinned() : [];

  // Subjects that actually produced an equation, not subjects that were
  // merely eligible: two animals with identical active sets yield nothing,
  // and a breed with a single measured animal yields nothing at all.
  const contributing = new Set<string>();
  for (const equation of equations) for (const [id] of equation.vote.animals) contributing.add(id);
  const contributors = contributing.size;

  const gaps = new Map<string, BaselineOffset>();
  for (const [key, finding] of solved) {
    if (!isBaseSlot(key)) continue;
    const breed = key.slice(BASE_SLOT_PREFIX.length);
    gaps.set(breed, {
      breed,
      relativeTo: reference,
      offset: finding.magnitude,
      support: finding.support,
      dissent: finding.dissent,
      animals: gapAnimals.get(key) ?? 0,
    });
  }

  return {
    attribute,
    slots: attributeSlots.length,
    // Base gaps travel in the solver as slots but are not gene effects.
    // Pinned slots were given, not found.
    findings: [...solved.values()]
      .filter((f) => f.gene !== BASE_SLOT_GENE && !pinnedKeys.has(slotKey(f)))
      .map((f) => (swings.has(slotKey(f)) ? { ...f, swing: true as const } : f))
      .sort(
        (a, b) =>
          a.depth - b.depth ||
          b.support - a.support ||
          a.gene.localeCompare(b.gene) ||
          a.expression.localeCompare(b.expression),
      ),
    // Stabled animals first: a disagreement the player can go and settle is
    // worth more than a louder one they cannot check, however large its count.
    // Checkable first, then the widest disagreements: a doubt backed by many
    // animals is far more likely the declaration's fault than one animal's.
    // The last keys only make ties deterministic, so the order does not depend
    // on which equations were walked first.
    geneDoubts: geneDoubts
      .map((d) => (swings.has(slotKey(d)) ? { ...d, swing: true as const } : d))
      .sort(
        (a, b) =>
          Number(b.checkable) - Number(a.checkable) ||
          b.animals - a.animals ||
          b.support - a.support ||
          a.gene.localeCompare(b.gene) ||
          a.expression.localeCompare(b.expression),
      ),
    contradictions: [...dissenters.entries()]
      .map(([subjectId, count]) => ({ subjectId, count, stabled: stabledIds.has(subjectId) }))
      .sort(
        (a, b) => Number(b.stabled) - Number(a.stabled) || b.count - a.count || a.subjectId.localeCompare(b.subjectId),
      ),
    pinned: [...pinnedKeys].filter((key) => !isBaseSlot(key)).length,
    pinnedDisputes: pinnedDisputes.sort(
      (a, b) =>
        b.support - a.support ||
        a.gene.localeCompare(b.gene) ||
        a.expression.localeCompare(b.expression) ||
        (a.breed ?? '').localeCompare(b.breed ?? ''),
    ),
    validation: validate(equations, solved, consumed),
    contributors,
    baselines: {
      ...inferBaselines(pooled, solved, signOf, gaps),
      ...(swings.size > 0 && { folded: [...swings].map((key) => key.split(':')[0]).sort() }),
    },
  };
}

/**
 * Read each breed's base off the animals, once the magnitudes are in.
 *
 * Every equation above is a difference so that the base never had to be
 * known. With the magnitudes solved it falls out per animal: subtract what
 * is known and `base + Σ unresolved` is left. Animals of one breed leaving
 * the same slots unresolved must read the same lump, so they are tallied
 * together and the majority rule applies as it does to magnitudes.
 *
 * A lump is not a lesser result. When the unresolved slot is one every
 * animal expresses, the corpus can never do better — no pair differs at it —
 * and the lump is exactly what the game's arithmetic makes observable.
 */
function inferBaselines(
  observations: readonly Observation[],
  solved: ReadonlyMap<string, StudyFinding>,
  signOf: ReadonlyMap<string, 1 | -1>,
  gaps: ReadonlyMap<string, BaselineOffset>,
): AttributeBaselines {
  /** Breed, then unresolved signature, then lump value to the animals reading it. */
  const lumps = new Map<string, Map<string, Map<number, string[]>>>();
  /** Baseline group to the pairing pool its animals are in. */
  const poolOf = new Map<string, string>();
  for (const { subject, active, value } of observations) {
    poolOf.set(subject.baselineGroup ?? subject.breed, subject.breed);
    let lump = value;
    const unresolved: string[] = [];
    for (const key of active) {
      const known = solved.get(key);
      if (known) lump -= known.magnitude;
      else unresolved.push(key);
    }
    const group = subject.baselineGroup ?? subject.breed;
    const bySignature = lumps.get(group) ?? new Map<string, Map<number, string[]>>();
    lumps.set(group, bySignature);
    const signature = unresolved.sort().join(',');
    const tally = bySignature.get(signature) ?? new Map<number, string[]>();
    bySignature.set(signature, tally);
    const ids = tally.get(lump);
    if (ids) ids.push(subject.id);
    else tally.set(lump, [subject.id]);
  }

  /** Per breed, every settled lump by signature. */
  const settled = new Map<string, Map<string, BaselineReading>>();
  for (const [breed, bySignature] of lumps) {
    const readings = new Map<string, BaselineReading>();
    for (const [signature, tally] of bySignature) {
      const { magnitude: lump, support, dissent, tied } = majority(tally);
      // Two readings with equal backing: the corpus has not settled this lump.
      if (tied) continue;
      const unresolved = signature ? signature.split(',') : [];
      let positives = 0;
      let negatives = 0;
      for (const key of unresolved) {
        if (signOf.get(key) === 1) positives++;
        else negatives++;
      }
      readings.set(signature, {
        breed,
        value: lump,
        unresolved,
        min: positives === 0 ? lump + negatives : null,
        max: negatives === 0 ? lump - positives : null,
        support,
        dissent,
        dissenters: [...tally].filter(([v]) => v !== lump).flatMap(([, ids]) => ids),
        witnesses: (tally.get(lump) ?? []).slice(0, MAX_WITNESSES),
      });
    }
    if (readings.size > 0) settled.set(breed, readings);
  }

  const readings = [...settled.values()]
    .map((bySignature) =>
      [...bySignature.values()].reduce((best, r) =>
        r.support > best.support || (r.support === best.support && r.unresolved.length < best.unresolved.length)
          ? r
          : best,
      ),
    )
    .sort((a, b) => b.support - a.support || a.breed.localeCompare(b.breed));

  // Lump gaps, only between groups that share a pool: across pools the
  // solver's gap already used every pair these lumps could offer, and more.
  // Read relative to the best-supported group, so each is placed once
  // against a common reference rather than against every other. An animal of
  // no recorded breed could be any of them, so its group is never compared.
  const offsets: BaselineOffset[] = [...gaps.values()];
  const reference = readings.find((r) => r.breed !== '')?.breed;
  const anchor = reference === undefined ? undefined : settled.get(reference);
  if (anchor) {
    for (const [breed, bySignature] of settled) {
      if (breed === reference || breed === '' || poolOf.get(breed) !== poolOf.get(reference as string)) continue;
      const tally = new Map<number, Array<[BaselineReading, BaselineReading]>>();
      for (const [signature, reading] of bySignature) {
        const other = anchor.get(signature);
        if (!other) continue;
        const offset = reading.value - other.value;
        const list = tally.get(offset);
        if (list) list.push([reading, other]);
        else tally.set(offset, [[reading, other]]);
      }
      if (tally.size === 0) continue;
      const { magnitude: offset, support, dissent, tied } = majority(tally);
      if (tied) continue;
      let animals = 0;
      for (const [a, b] of tally.get(offset) ?? []) animals += a.support + b.support;
      offsets.push({ breed, relativeTo: reference as string, offset, support, dissent, animals });
    }
  }
  offsets.sort((a, b) => b.animals - a.animals || a.breed.localeCompare(b.breed));

  return { readings: tightenThroughGaps(readings, gaps), offsets };
}

/**
 * Share bounds between breeds whose gap is known.
 *
 * `base(B) = base(R) + gap`, so a bound on either base is a bound on the
 * other. The gaps all point at one reference breed, so pooling every bound
 * onto the reference and handing it back out is the whole propagation.
 * This is where an exact base in one breed becomes an exact base in every
 * breed linked to it, and where two one-sided bounds of opposite sign
 * become a range.
 */
export function tightenThroughGaps(
  readings: readonly BaselineReading[],
  gaps: ReadonlyMap<string, BaselineOffset>,
): BaselineReading[] {
  const first = gaps.values().next();
  if (first.done) return [...readings];
  // No reading for the reference itself is needed: the gaps alone link
  // every other breed to each other.
  const referenceBreed = first.value.relativeTo;

  /** `base(breed) − base(reference)`, for every breed linked to the reference. */
  const shift = (breed: string) => (breed === referenceBreed ? 0 : gaps.get(breed)?.offset);

  // Every linked breed's own bounds, moved onto the reference's scale, and
  // which breed supplied each side. Min and max are pooled apart: a breed
  // whose own reading bounds only one side still bounds that side for all.
  let min: { value: number; from: string } | null = null;
  let max: { value: number; from: string } | null = null;
  for (const r of readings) {
    const offset = shift(r.breed);
    if (offset === undefined) continue;
    if (r.min !== null && (min === null || r.min - offset > min.value)) min = { value: r.min - offset, from: r.breed };
    if (r.max !== null && (max === null || r.max - offset < max.value)) max = { value: r.max - offset, from: r.breed };
  }

  return readings.map((r) => {
    const offset = shift(r.breed);
    if (offset === undefined) return r;
    const next = { ...r };
    let changed = false;
    // A bound supplied by the breed's own reading is not "via" anything.
    if (min && min.from !== r.breed && (r.min === null || min.value + offset > r.min)) {
      next.min = min.value + offset;
      next.minVia = { breed: min.from, offset: offset - (shift(min.from) as number) };
      changed = true;
    }
    if (max && max.from !== r.breed && (r.max === null || max.value + offset < r.max)) {
      next.max = max.value + offset;
      next.maxVia = { breed: max.from, offset: offset - (shift(max.from) as number) };
      changed = true;
    }
    return changed ? next : r;
  });
}

/** A slot the equations pin jointly, though no single equation isolates it. */
interface DeterminedSlot {
  key: string;
  value: Frac;
  /** Animal pairs behind the residual equations mentioning this slot — how much evidence touches it. */
  support: number;
  /**
   * Every vote behind those equations, whole.
   *
   * Truncated to `MAX_WITNESSES` only where it is displayed.
   * `needsTwoMistakes` intersects the pairs to ask whether one animal could
   * be behind the lot, and handing it a three-item sample would answer that
   * question about the sample rather than about the evidence.
   */
  votes: Vote[];
}

/** What a subsystem pass produced, plus the equations it used them from. */
interface SubsystemResult {
  found: DeterminedSlot[];
  /**
   * Equations satisfied by construction, which `validate` must skip.
   *
   * Every equation in a solved component is reproduced exactly by the
   * solution read off it — the same reason `commit` consumes the equation a
   * derived finding came from. Scoring against them would be the engine
   * marking its own work.
   */
  consumed: Set<number>;
}

/**
 * Slots the equation system determines that substitution cannot reach.
 *
 * The fixpoint accepts a slot only when it is the *sole* remaining unknown
 * in some equation. That is triangular: two equations in two unknowns
 * determine both, and it takes neither. This closes that gap by asking the
 * question elimination answers — which variables does the system pin,
 * whatever order you solve in?
 *
 * A variable is uniquely determined exactly when `e_j` lies in the row space
 * of the coefficient matrix. In reduced row echelon form that reads off
 * directly: column `j` is a pivot, and its row has no non-zero entry in any
 * free (non-pivot) column. Anything else leaves `x_j` moving along the null
 * space, and a value that depends on the elimination order is not knowledge.
 *
 * This is still entailment, not estimation. A determined slot is forced by
 * the corpus exactly as a single-difference pair forces a `direct` finding;
 * the only difference is how many equations had to be combined to see it.
 *
 * Solved per connected component over shared slots, which does three jobs at
 * once: it keeps the matrices small (elimination touches every row on every
 * pivot, so one big system costs far more than several small ones), it makes
 * "inconsistent" a local verdict so one bad animal cannot withdraw an
 * unrelated slot, and it bounds what has to be marked `consumed`.
 *
 * A component whose rows reduce to `0 = k` publishes nothing: the
 * contradiction belongs to the combination rather than to any one slot, so
 * there is no majority to take and picking a pivot value would republish a
 * dispute as certainty.
 *
 * Rows already reduced to no unknowns are dropped rather than checked here —
 * those dispute findings that are already published, which the fixpoint's
 * blame accounting reports through `contradictions`.
 */
function determinedSlots(
  equations: readonly Equation[],
  solved: ReadonlyMap<string, StudyFinding>,
  slots: SlotIndex,
): SubsystemResult {
  // Residual system: substitute what is already known, keep what is not.
  interface Row {
    terms: Map<string, 1 | -1>;
    delta: number;
    vote: Vote;
  }
  const rowsIn: Row[] = [];
  for (const equation of equations) {
    const terms = new Map<string, 1 | -1>();
    let delta = equation.delta;
    for (const [key, sign] of equation.terms) {
      const known = solved.get(key);
      if (known) delta -= sign * known.magnitude;
      else terms.set(key, sign);
    }
    // A row with nothing left unknown says something about findings already
    // published, not about a new slot. Disagreement among those is the
    // fixpoint's business and is already reported through `contradictions`.
    if (terms.size === 0) continue;
    rowsIn.push({ terms, delta, vote: equation.vote });
  }
  if (rowsIn.length === 0) return { found: [], consumed: new Set() };

  // Split into connected components over shared slots. Two rows with no slot
  // in common cannot inform each other, so solving them together only makes
  // the matrix bigger — elimination reduces every row on every pivot, so cost
  // grows with the square of the row count rather than with the unknowns.
  // Components also make "inconsistent" a local verdict: one mis-recorded
  // animal must not be able to withdraw an unrelated slot.
  // Union-find over slot numbers, in a typed array rather than a `Map` of keys.
  const parent = new Int32Array(slots.keys.length).map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const firstSlot = (row: Row): number => {
    for (const key of row.terms.keys()) return slots.index.get(key) as number;
    return -1;
  };
  for (const row of rowsIn) {
    const first = firstSlot(row);
    for (const key of row.terms.keys()) {
      const ra = find(first);
      const rb = find(slots.index.get(key) as number);
      if (ra !== rb) parent[ra] = rb;
    }
  }
  const components = new Map<number, Row[]>();
  for (const row of rowsIn) {
    const root = find(firstSlot(row));
    const list = components.get(root);
    if (list) list.push(row);
    else components.set(root, [row]);
  }

  const found: DeterminedSlot[] = [];
  const consumed = new Set<number>();

  for (const componentRows of components.values()) {
    // Identical equations carry identical information. Two animals differing
    // the same way are common in a stable bred from a few lines, and every
    // duplicate costs a full reduction pass.
    const seen = new Set<string>();
    const rows: Row[] = [];
    for (const row of componentRows) {
      // Slot numbers rather than keys: a numeric sort, and a short string.
      const signature = `${[...row.terms]
        .map(([k, s]) => (slots.index.get(k) as number) * 2 + (s === 1 ? 0 : 1))
        .sort((a, b) => a - b)
        .join(',')}=${row.delta}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      rows.push(row);
    }

    const vars = [...new Set(rows.flatMap((r) => [...r.terms.keys()]))];
    const column = new Map(vars.map((v, i) => [v, i]));
    const width = vars.length + 1;
    const matrix = rows.map((r) => {
      const row = new Array<Frac>(width).fill(frac(0n));
      for (const [key, sign] of r.terms) row[column.get(key) as number] = frac(BigInt(sign));
      row[vars.length] = frac(BigInt(r.delta));
      return row;
    });

    const pivotOfRow: number[] = [];
    let rank = 0;
    for (let c = 0; c < vars.length && rank < matrix.length; c++) {
      let pivot = -1;
      for (let i = rank; i < matrix.length; i++) {
        if (!fIsZero(matrix[i][c])) {
          pivot = i;
          break;
        }
      }
      if (pivot === -1) continue;
      [matrix[rank], matrix[pivot]] = [matrix[pivot], matrix[rank]];
      const lead = matrix[rank][c];
      for (let k = c; k < width; k++) matrix[rank][k] = fDiv(matrix[rank][k], lead);
      for (let i = 0; i < matrix.length; i++) {
        if (i === rank) continue;
        const factor = matrix[i][c];
        if (fIsZero(factor)) continue;
        for (let k = c; k < width; k++) matrix[i][k] = fSub(matrix[i][k], fMul(factor, matrix[rank][k]));
      }
      pivotOfRow[rank] = c;
      rank++;
    }

    // A row reduced to `0 = k` means the animals in this component contradict
    // each other. There is no "majority" to take — the contradiction is a
    // property of the combination, not of one slot — so the component
    // publishes nothing and the equations stay available to `validate`.
    let contradictory = false;
    for (let i = rank; i < matrix.length; i++) {
      if (!fIsZero(matrix[i][vars.length])) {
        contradictory = true;
        break;
      }
    }
    if (contradictory) continue;

    const pivotColumns = new Set(pivotOfRow.slice(0, rank));
    const componentFound: DeterminedSlot[] = [];
    for (let i = 0; i < rank; i++) {
      const pc = pivotOfRow[i];
      let isolated = true;
      for (let c = 0; c < vars.length; c++) {
        if (c === pc || pivotColumns.has(c)) continue;
        if (!fIsZero(matrix[i][c])) {
          isolated = false;
          break;
        }
      }
      if (!isolated) continue;
      const key = vars[pc];
      const touching = componentRows.filter((r) => r.terms.has(key));
      const votes = touching.map((r) => r.vote);
      componentFound.push({ key, value: matrix[i][vars.length], support: weightOf(votes), votes });
    }
    if (componentFound.length === 0) continue;
    found.push(...componentFound);
    // Every equation here is reproduced by the solution read off it, so none
    // of them is a held-out test any more.
    for (const row of componentRows) consumed.add(row.vote.equation);
  }

  return { found, consumed };
}

/**
 * Score the findings against equations none of them came from.
 *
 * Only pairs differing at two or more solved slots are used: a
 * single-difference pair is the very equation its finding was read off, so
 * scoring against it would be circular.
 */
function validate(
  equations: readonly Equation[],
  solved: ReadonlyMap<string, StudyFinding>,
  consumed: ReadonlySet<number>,
): ValidationReport {
  let tested = 0;
  let exact = 0;
  let stabledTested = 0;
  let stabledExact = 0;
  /** Per animal, how often each error size was seen. */
  const misses = new Map<string, Map<number, number>>();
  const noteMiss = (id: string, error: number, times: number): void => {
    const byError = misses.get(id) ?? new Map<number, number>();
    byError.set(error, (byError.get(error) ?? 0) + times);
    misses.set(id, byError);
  };
  for (const equation of equations) {
    // `terms.size < 2` drops the single-difference equations a direct
    // finding is read off; `consumed` drops the wider ones a derived
    // finding was read off. What remains is genuinely held out.
    if (equation.terms.size < 2 || consumed.has(equation.vote.equation)) continue;
    let predicted = 0;
    let complete = true;
    for (const [key, sign] of equation.terms) {
      const finding = solved.get(key);
      if (!finding) {
        complete = false;
        break;
      }
      predicted += sign * finding.magnitude;
    }
    if (!complete) continue;
    // Weighted: a group equation is one test per animal pair it stands for.
    const { weight, stabledWeight, animals } = equation.vote;
    const hit = predicted === equation.delta;
    tested += weight;
    if (hit) exact += weight;
    else {
      const error = Math.abs(predicted - equation.delta);
      for (const [id, n] of animals) noteMiss(id, error, n);
    }
    stabledTested += stabledWeight;
    if (hit) stabledExact += stabledWeight;
  }

  const suspects: ValidationSuspect[] = [];
  for (const [subjectId, byError] of misses) {
    let failures = 0;
    let offset = 0;
    let best = 0;
    for (const [error, count] of byError) {
      failures += count;
      if (count > best) {
        best = count;
        offset = error;
      }
    }
    suspects.push({ subjectId, failures, offset, offsetShare: best / failures, offsets: [...byError] });
  }
  // Worst first, and a concentrated offset ahead of a scattered one at the
  // same count: the concentrated one is the likelier mis-typed record.
  suspects.sort(
    (a, b) => b.failures - a.failures || b.offsetShare - a.offsetShare || a.subjectId.localeCompare(b.subjectId),
  );

  return { tested, exact, stabledTested, stabledExact, suspects };
}

/** Run every attribute present in `slots`. */
export function studyAll(
  subjects: readonly StudySubject[],
  slots: readonly EffectSlot[],
  options: StudyOptions = {},
): AttributeStudy[] {
  const grouped = slotsByAttribute(slots);
  return [...grouped.entries()]
    .map(([attribute, attributeSlots]) => studyAttribute(subjects, attribute, attributeSlots, options))
    .sort((a, b) => a.attribute.localeCompare(b.attribute));
}
