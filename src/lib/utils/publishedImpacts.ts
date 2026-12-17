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
