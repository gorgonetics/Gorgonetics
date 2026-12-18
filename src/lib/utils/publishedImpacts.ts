/**
 * Published gene impacts: the settled output of the study, as a file.
 *
 * Once the community catalogue stopped turning up new magnitudes, the study's
 * answers became worth sharing as data in their own right. A release ships
 * one file per species under `assets/impacts/`, produced by
 * `pnpm impacts:publish` from the community catalogue alone, minus the
 * records listed in `assets/impacts/excluded.json`. Design:
 * docs/design/published-gene-impacts-v1.md.
 *
 * This module is the format: what goes in the file, how it is written so a
 * rerun over the same corpus produces no diff, and how two files differ.
 * Pure functions; the run itself lives in `tests/impacts/`.
 *
 * ## What is published
 *
 *  - A gene effect the study found with **no dissent**, whatever its tier.
 *    A gene has up to two entries, one per expression, because the study
 *    solves the dominant and the recessive effect as separate unknowns.
 *  - A swing gene (both effects on one attribute, opposite signs) only as its
 *    gap: the study cannot split it, and neither does the file.
 *  - A breed's base for an attribute only when the study pins it exactly
 *    (`min === max`) with no dissent. For a species paired as one pool
 *    (beewasp), only for attributes whose breeds the study read as sharing
 *    one base: elsewhere the pooling itself is in doubt.
 *
 * Every entry records the declaration it was measured against (attribute,
 * sign, breed), so a reader can retire an entry whose gene declaration has
 * changed since, instead of applying a magnitude to an effect it was never
 * measured on.
 */

import type { AttributeStudy, EffectSlot, Expression, FindingTier } from '#lib/utils/attributeStudy.js';
import { slotKey } from '#lib/utils/attributeStudy.js';

export const PUBLISHED_IMPACTS_SCHEMA = 1;

export interface PublishedImpact {
  gene: string;
  expression: Expression;
  /** Lowercased, as `parseEffect` gives it. */
  attribute: string;
  /** The declared direction the magnitude was measured against. */
  sign: 1 | -1;
  /** The breed the gene is locked to, or `''`. */
  breed: string;
  /** Signed integer points. */
  magnitude: number;
  tier: FindingTier;
  support: number;
}

/**
 * A swing gene's gap: recessive effect minus dominant effect, on one
 * attribute. `sign` is the recessive effect's declared sign; the dominant
 * one is its opposite.
 */
export interface PublishedSwing {
  gene: string;
  attribute: string;
  sign: 1 | -1;
  breed: string;
  gap: number;
  tier: FindingTier;
  support: number;
}

export interface PublishedBase {
  attribute: string;
  /** The baseline group: the breed, or the recorded breed inside a pool. */
  breed: string;
  value: number;
  support: number;
  /**
   * Swing genes whose dominant effect sits inside this base, as the study
   * folds them (see `buildEffectSlots`). Omitted when none.
   */
  folded?: string[];
}

export interface PublishedImpactsFile {
  schema: number;
  species: string;
  generatedAt: string;
  source: {
    /** Commit the run was made from; informational, never compared. */
    commit: string;
    /** Catalogue entries of this species examined. */
    considered: number;
    /** Animals the study learnt from. */
    used: number;
    /** Entries left out because they are listed in `excluded.json`. */
    excluded: number;
    /** SHA-256 over the animals used and their readings. */
    corpusHash: string;
  };
  /** The study's out-of-sample score over the corpus, pooled across attributes. */
  validation: { tested: number; exact: number };
  /** Per attribute, the slots the gene table declares and how many are published. */
  coverage: Record<string, { slots: number; published: number }>;
  impacts: PublishedImpact[];
  swings: PublishedSwing[];
  bases: PublishedBase[];
}

export interface BuildInput {
  species: string;
  studies: readonly AttributeStudy[];
  slots: readonly EffectSlot[];
  /** `StudyRun.sharedBase`: null for a breed-scoped species. */
  sharedBase: { same: string[]; different: string[] } | null;
  source: PublishedImpactsFile['source'];
  generatedAt: string;
}

const byKey =
  <T>(key: (item: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/** Build the file for one species from a finished study run. */
export function buildPublishedImpacts(input: BuildInput): PublishedImpactsFile {
  const slotByKey = new Map(input.slots.map((slot) => [slotKey(slot), slot]));
  const impacts: PublishedImpact[] = [];
  const swings: PublishedSwing[] = [];
  const bases: PublishedBase[] = [];
  const coverage: PublishedImpactsFile['coverage'] = {};
  const validation = { tested: 0, exact: 0 };
  const pooledSame = input.sharedBase ? new Set(input.sharedBase.same) : null;

  for (const study of input.studies) {
    validation.tested += study.validation.tested;
    validation.exact += study.validation.exact;
    let published = 0;
    for (const finding of study.findings) {
      if (finding.dissent !== 0) continue;
      const slot = slotByKey.get(slotKey(finding));
      // A finding always names a declared slot; skip rather than invent a
      // declaration if that ever stops being true.
      if (!slot) continue;
      published++;
      if (slot.swing) {
        swings.push({
          gene: finding.gene,
          attribute: slot.attribute,
          sign: slot.sign,
          breed: slot.breed,
          gap: finding.magnitude,
          tier: finding.tier,
          support: finding.support,
        });
        continue;
      }
      impacts.push({
        gene: finding.gene,
        expression: finding.expression,
        attribute: slot.attribute,
        sign: slot.sign,
        breed: slot.breed,
        magnitude: finding.magnitude,
        tier: finding.tier,
        support: finding.support,
      });
    }
    coverage[study.attribute] = { slots: study.slots, published };

    if (pooledSame && !pooledSame.has(study.attribute)) continue;
    const folded = [...(study.baselines.folded ?? [])].sort();
    for (const reading of study.baselines.readings) {
      if (reading.min === null || reading.min !== reading.max || reading.dissent !== 0) continue;
      bases.push({
        attribute: study.attribute,
        breed: reading.breed,
        value: reading.min,
        support: reading.support,
        ...(folded.length > 0 ? { folded } : {}),
      });
    }
  }

  impacts.sort(byKey((i) => `${i.gene}:${i.expression}`));
  swings.sort(byKey((s) => s.gene));
  bases.sort(byKey((b) => `${b.attribute}\u0000${b.breed}`));
  const sortedCoverage = Object.fromEntries(Object.entries(coverage).sort(byKey(([attribute]) => attribute)));

  return {
    schema: PUBLISHED_IMPACTS_SCHEMA,
    species: input.species,
    generatedAt: input.generatedAt,
    source: input.source,
    validation,
    coverage: sortedCoverage,
    impacts,
    swings,
    bases,
  };
}

/**
 * The text written to disk: two-space JSON, but one line per entry so a
 * changed magnitude is a one-line diff.
 */
export function serializePublishedImpacts(file: PublishedImpactsFile): string {
  const rows = (items: readonly object[]): string =>
    items.length === 0 ? '[]' : `[\n${items.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`;
  const coverage = Object.entries(file.coverage)
    .map(([attribute, value]) => `    ${JSON.stringify(attribute)}: ${JSON.stringify(value)}`)
    .join(',\n');
  return [
    '{',
    `  "schema": ${file.schema},`,
    `  "species": ${JSON.stringify(file.species)},`,
    `  "generatedAt": ${JSON.stringify(file.generatedAt)},`,
    `  "source": ${JSON.stringify(file.source)},`,
    `  "validation": ${JSON.stringify(file.validation)},`,
    `  "coverage": ${coverage ? `{\n${coverage}\n  }` : '{}'},`,
    `  "impacts": ${rows(file.impacts)},`,
    `  "swings": ${rows(file.swings)},`,
    `  "bases": ${rows(file.bases)}`,
    '}',
    '',
  ].join('\n');
}

/**
 * Whether two files say the same thing. The run's time and commit are left
 * out, so rerunning over an unchanged corpus is not a change.
 */
export function samePublishedContent(a: PublishedImpactsFile, b: PublishedImpactsFile): boolean {
  const strip = (file: PublishedImpactsFile) =>
    serializePublishedImpacts({ ...file, generatedAt: '', source: { ...file.source, commit: '' } });
  return strip(a) === strip(b);
}

export interface PublishedChange {
  kind: 'impact' | 'swing' | 'base';
  key: string;
  before: number | null;
  after: number | null;
}

/** Every value that is new, changed or gone between two files, in file order. */
export function diffPublishedImpacts(
  before: PublishedImpactsFile | null,
  after: PublishedImpactsFile,
): PublishedChange[] {
  const changes: PublishedChange[] = [];
  const compare = <T>(kind: PublishedChange['kind'], key: (item: T) => string, value: (item: T) => number) => {
    return (old: readonly T[], next: readonly T[]) => {
      const was = new Map(old.map((item) => [key(item), value(item)]));
      const now = new Map(next.map((item) => [key(item), value(item)]));
      for (const [k, v] of now) {
        const prev = was.get(k);
        if (prev !== v) changes.push({ kind, key: k, before: prev ?? null, after: v });
      }
      for (const [k, v] of was) if (!now.has(k)) changes.push({ kind, key: k, before: v, after: null });
    };
  };
  compare<PublishedImpact>(
    'impact',
    (i) => `${i.gene} ${i.expression}`,
    (i) => i.magnitude,
  )(before?.impacts ?? [], after.impacts);
  compare<PublishedSwing>(
    'swing',
    (s) => s.gene,
    (s) => s.gap,
  )(before?.swings ?? [], after.swings);
  compare<PublishedBase>(
    'base',
    (b) => `${b.breed || '(any)'} ${b.attribute}`,
    (b) => b.value,
  )(before?.bases ?? [], after.bases);
  return changes;
}

/** A Markdown summary of one species' run, for the PR body and the job log. */
export function summarizePublishedImpacts(before: PublishedImpactsFile | null, after: PublishedImpactsFile): string {
  const changes = diffPublishedImpacts(before, after);
  const totalSlots = Object.values(after.coverage).reduce((sum, c) => sum + c.slots, 0);
  const totalPublished = Object.values(after.coverage).reduce((sum, c) => sum + c.published, 0);
  const { tested, exact } = after.validation;
  const lines = [
    `### ${after.species}`,
    '',
    `- Corpus: ${after.source.used} animals used of ${after.source.considered} catalogue entries, ${after.source.excluded} excluded by \`excluded.json\`.`,
    `- Published: ${after.impacts.length} effects and ${after.swings.length} swing gaps (${totalPublished} of ${totalSlots} declared slots), ${after.bases.length} exact base values.`,
    `- Validation: ${exact} of ${tested} held-out predictions exact${tested > 0 ? ` (${((100 * exact) / tested).toFixed(1)}%)` : ''}.`,
  ];
  const changed = changes.filter((c) => c.before !== null && c.after !== null);
  const added = changes.filter((c) => c.before === null);
  const dropped = changes.filter((c) => c.after === null);
  if (!before) {
    lines.push('- First published file for this species.');
  } else if (changes.length === 0) {
    lines.push('- No value changed since the committed file.');
  } else {
    lines.push(
      `- Since the committed file: ${added.length} new, ${changed.length} changed, ${dropped.length} dropped.`,
    );
  }
  if (before && changed.length + dropped.length > 0) {
    lines.push(
      '',
      '**Changed or dropped values need a look before merging:** a published value was meant to be settled.',
    );
    lines.push('', '| Kind | Entry | Before | After |', '| --- | --- | --- | --- |');
    for (const c of [...changed, ...dropped]) lines.push(`| ${c.kind} | ${c.key} | ${c.before} | ${c.after ?? '—'} |`);
  }
  if (before && added.length > 0) {
    lines.push('', `<details><summary>${added.length} new values</summary>`, '');
    for (const c of added) lines.push(`- ${c.kind} ${c.key}: ${c.after}`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}

// ── Reading the file in the app ─────────────────────────────────────────────

const GENE_ID = /^[0-9]{2}[A-Z][0-9]$/;
const TIERS: ReadonlySet<string> = new Set(['direct', 'derived', 'system']);
const isSign = (v: unknown): v is 1 | -1 => v === 1 || v === -1;
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function validImpact(e: Partial<PublishedImpact>): boolean {
  return (
    typeof e.gene === 'string' &&
    GENE_ID.test(e.gene) &&
    (e.expression === 'dominant' || e.expression === 'recessive') &&
    typeof e.attribute === 'string' &&
    isSign(e.sign) &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.magnitude) &&
    typeof e.tier === 'string' &&
    TIERS.has(e.tier) &&
    isCount(e.support)
  );
}

function validSwing(e: Partial<PublishedSwing>): boolean {
  return (
    typeof e.gene === 'string' &&
    GENE_ID.test(e.gene) &&
    typeof e.attribute === 'string' &&
    isSign(e.sign) &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.gap) &&
    typeof e.tier === 'string' &&
    TIERS.has(e.tier) &&
    isCount(e.support)
  );
}

function validBase(e: Partial<PublishedBase>): boolean {
  return (
    typeof e.attribute === 'string' &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.value) &&
    isCount(e.support) &&
    (e.folded === undefined || (Array.isArray(e.folded) && e.folded.every((g) => typeof g === 'string')))
  );
}

/**
 * Read a bundled file, or `null` if it is not one this build understands.
 *
 * All or nothing: a file with one malformed entry was not written by
 * `pnpm impacts:publish`, so none of it is trusted. A newer schema is
 * refused rather than half-read, because a field this build does not know
 * may change what the others mean.
 */
export function parsePublishedImpacts(text: string, species: string): PublishedImpactsFile | null {
  let data: Partial<PublishedImpactsFile>;
  try {
    data = JSON.parse(text) as Partial<PublishedImpactsFile>;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (data.schema !== PUBLISHED_IMPACTS_SCHEMA || data.species !== species) return null;
  if (!Array.isArray(data.impacts) || !Array.isArray(data.swings) || !Array.isArray(data.bases)) return null;
  if (!data.impacts.every(validImpact) || !data.swings.every(validSwing) || !data.bases.every(validBase)) return null;
  return data as PublishedImpactsFile;
}

/** The published values that still apply to this install's gene table. */
export interface ApplicablePublished {
  /**
   * Scoring points by `slotKey`, in the shape `buildAttributeMagnitudes`
   * gives a study's findings: a swing as its whole gap on the positive side
   * and `0` on the negative one.
   */
  points: ReadonlyMap<string, number>;
  /**
   * The published value per slot as the study itself states one: the
   * magnitude for an effect, the gap (on the recessive key) for a swing.
   * What a local finding is compared against.
   */
  values: ReadonlyMap<string, number>;
  /**
   * Slots with a published value, as `slotKey` to the attribute they move;
   * a swing is its recessive slot. What coverage counts.
   */
  slots: ReadonlyMap<string, string>;
  /**
   * Entries whose gene declaration no longer matches the one they were
   * measured against, as `slotKey`s. Not applied: the magnitude belongs to
   * an effect this gene table no longer declares.
   */
  retired: string[];
}

/**
 * Match a file against the current gene table.
 *
 * An entry applies only while its slot is still declared exactly as it was
 * measured: same attribute, same sign, same breed, and a swing still a swing.
 * Anything else retires that one entry. A player who re-points a gene in the
 * Genes tab, or a later template fix, then gets the study's own answer for
 * it instead of a number measured on a different question.
 */
export function applicablePublished(file: PublishedImpactsFile, slots: readonly EffectSlot[]): ApplicablePublished {
  const slotByKey = new Map(slots.map((slot) => [slotKey(slot), slot]));
  const points = new Map<string, number>();
  const values = new Map<string, number>();
  const covered = new Map<string, string>();
  const retired: string[] = [];
  const matches = (
    slot: EffectSlot | undefined,
    e: { attribute: string; sign: 1 | -1; breed: string },
    swing: boolean,
  ) =>
    slot !== undefined &&
    (slot.swing === true) === swing &&
    slot.attribute === e.attribute &&
    slot.sign === e.sign &&
    slot.breed === e.breed;

  for (const impact of file.impacts) {
    const key = slotKey(impact);
    if (!matches(slotByKey.get(key), impact, false)) {
      retired.push(key);
      continue;
    }
    points.set(key, impact.magnitude);
    values.set(key, impact.magnitude);
    covered.set(key, impact.attribute);
  }
  for (const swing of file.swings) {
    const recessive = slotKey({ gene: swing.gene, expression: 'recessive' });
    if (!matches(slotByKey.get(recessive), swing, true)) {
      retired.push(recessive);
      continue;
    }
    points.set(recessive, Math.max(swing.gap, 0));
    points.set(slotKey({ gene: swing.gene, expression: 'dominant' }), Math.max(-swing.gap, 0));
    values.set(recessive, swing.gap);
    covered.set(recessive, swing.attribute);
  }
  return { points, values, slots: covered, retired };
}

/** A slot where the player's own study and the published value disagree. */
export interface PublishedDispute {
  gene: string;
  expression: Expression;
  attribute: string;
  swing: boolean;
  published: number;
  local: number;
  /** The local finding's support and dissent, for weighing it. */
  support: number;
  dissent: number;
}

/**
 * Local findings that contradict a published value.
 *
 * The published value still wins in the scoring table: it rests on the whole
 * catalogue, a local finding on one player's animals. A disagreement is
 * still worth showing, because either side can be the wrong one.
 */
export function publishedDisputes(
  studies: readonly AttributeStudy[],
  applicable: ApplicablePublished,
): PublishedDispute[] {
  const out: PublishedDispute[] = [];
  for (const study of studies) {
    for (const finding of study.findings) {
      const published = applicable.values.get(slotKey(finding));
      if (published === undefined || published === finding.magnitude) continue;
      out.push({
        gene: finding.gene,
        expression: finding.expression,
        attribute: finding.attribute,
        swing: finding.swing === true,
        published,
        local: finding.magnitude,
        support: finding.support,
        dissent: finding.dissent,
      });
    }
  }
  return out.sort(byKey((d) => `${d.gene}:${d.expression}`));
}
