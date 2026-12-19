/**
 * Projected attributes: what an animal's attribute values should read, from
 * its genes alone, as far as the study knows.
 *
 * The game's arithmetic is exact (see `attributeStudy`): an attribute is its
 * breed's base plus the size of every effect the animal expresses. So a
 * value can be projected for an animal no one has read yet, such as a wild
 * one, once the base and the sizes it expresses are known. What is not
 * known is never estimated: an expressed effect with no measured size is
 * counted by its declared sign and travels with the value, as the impact
 * lens does, and a locus hidden at the player's genetics skill is counted
 * apart, since it could express either effect.
 *
 * The base comes from the study's reading of the animal's breed. Often a
 * breed's reading is a lump, `base + Σ unresolved`: slots every animal of
 * the breed expresses never differ between two of them, so no pair can
 * separate them from the base. The lump still serves an animal that
 * expresses every one of those slots, which is exactly the case it was read
 * from. Failing that, an exact base (the study's or the published one) is
 * used on its own.
 *
 * Pure functions. No DB, no Svelte.
 */

import { type BaselineReading, type EffectSlot, slotKey } from '#lib/utils/attributeStudy.js';

/** Where a projection's base came from. */
export type BaseSource = 'reading' | 'exact' | 'published';

export interface AttributeProjection {
  /** Lowercased attribute name, matching `EffectSlot.attribute`. */
  attribute: string;
  /**
   * The projected value before the game's 0–100 display range is applied,
   * or `null` when no base is known for the breed.
   */
  raw: number | null;
  /** `raw` within the range the game displays, or `null`. */
  value: number | null;
  base: BaseSource | null;
  /** Expressed effects with a known size, base excluded. */
  known: number;
  /** Expressed effects with no known size, by declared sign. */
  unknownPositive: number;
  unknownNegative: number;
  /** Loci affecting this attribute that are hidden (`?`) or missing, so left out. */
  hidden: number;
}

export interface ProjectionInput {
  /** Gene id to allele state (`D` | `R` | `x` | `?`). */
  genes: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Every declared effect slot of the species (`buildEffectSlots`). */
  slots: readonly EffectSlot[];
  /**
   * The breed whose breed-locked genes apply: the animal's breed for a
   * breed-scoped species, `''` for one paired as a single pool.
   */
  pool: string;
  /** The baseline group whose base the animal reads: normally its breed. */
  group: string;
  /** A slot's known size; for a swing slot, the gap `recessive − dominant`. */
  sizeOf: (slot: EffectSlot) => number | undefined;
  /** The study's reading of `group`'s base, per lowercased attribute. */
  readings?: ReadonlyMap<string, BaselineReading>;
  /**
   * Published exact bases, keyed `attribute\u0000group`, with the swing
   * genes folded into them (`pinnedFromPublished`).
   */
  publishedBases?: ReadonlyMap<string, { value: number; folded: readonly string[] }>;
  /** Attributes to report, in order; default every attribute the slots name. */
  attributes?: readonly string[];
}

const ATTRIBUTE_MIN = 0;
const ATTRIBUTE_MAX = 100;
const clamp = (v: number) => Math.min(ATTRIBUTE_MAX, Math.max(ATTRIBUTE_MIN, v));

/** Whether `state` expresses `slot`'s side. A mixed `x` expresses as dominant. */
function expresses(state: string, slot: EffectSlot): boolean {
  if (slot.expression === 'recessive') return state === 'R';
  return state === 'D' || state === 'x';
}

function stateOf(genes: ProjectionInput['genes'], gene: string): string | undefined {
  return genes instanceof Map ? genes.get(gene) : (genes as Record<string, string>)[gene];
}

/** One attribute's projection; see the module comment for the rules. */
function projectOne(attribute: string, attributeSlots: readonly EffectSlot[], input: ProjectionInput) {
  const hiddenGenes = new Set<string>();
  const active: EffectSlot[] = [];
  for (const slot of attributeSlots) {
    if (slot.breed && slot.breed !== input.pool) continue;
    const state = stateOf(input.genes, slot.gene);
    if (state === undefined || state === '?') {
      hiddenGenes.add(slot.gene);
      continue;
    }
    if (expresses(state, slot)) active.push(slot);
  }
  const activeKeys = new Set(active.map(slotKey));

  // The base, and the slots it already holds.
  let base: number | null = null;
  let source: BaseSource | null = null;
  let absorbed: ReadonlySet<string> = new Set();
  const reading = input.readings?.get(attribute);
  if (reading?.unresolved.every((key) => activeKeys.has(key))) {
    base = reading.value;
    source = reading.unresolved.length === 0 ? 'exact' : 'reading';
    absorbed = new Set(reading.unresolved);
  } else if (reading && reading.min !== null && reading.min === reading.max) {
    base = reading.min;
    source = 'exact';
  } else {
    const published = input.publishedBases?.get(`${attribute}\u0000${input.group}`);
    // Measured with the attribute's swing genes folded in: valid only if
    // those are this table's swing genes too.
    const folded = attributeSlots
      .filter((s) => s.swing)
      .map((s) => s.gene)
      .sort();
    const theirs = published ? [...published.folded].sort() : [];
    if (published && theirs.length === folded.length && theirs.every((g, i) => g === folded[i])) {
      base = published.value;
      source = 'published';
    }
  }

  let known = 0;
  let unknownPositive = 0;
  let unknownNegative = 0;
  for (const slot of active) {
    if (absorbed.has(slotKey(slot))) continue;
    const size = input.sizeOf(slot);
    if (size !== undefined) known += size;
    else if (slot.sign > 0) unknownPositive++;
    else unknownNegative++;
  }
  const raw = base === null ? null : base + known;
  return {
    attribute,
    raw,
    value: raw === null ? null : clamp(raw),
    base: source,
    known,
    unknownPositive,
    unknownNegative,
    hidden: hiddenGenes.size,
  } satisfies AttributeProjection;
}

/** Every attribute's projection for one animal. */
export function projectAttributes(input: ProjectionInput): AttributeProjection[] {
  const byAttribute = new Map<string, EffectSlot[]>();
  for (const slot of input.slots) {
    const list = byAttribute.get(slot.attribute);
    if (list) list.push(slot);
    else byAttribute.set(slot.attribute, [slot]);
  }
  const attributes = input.attributes ?? [...byAttribute.keys()].sort();
  return attributes.map((attribute) => projectOne(attribute, byAttribute.get(attribute) ?? [], input));
}

/** Whether a projection is the value itself, with nothing unmeasured or hidden around it. */
export function isExactProjection(p: AttributeProjection): boolean {
  return p.raw !== null && p.unknownPositive === 0 && p.unknownNegative === 0 && p.hidden === 0;
}
