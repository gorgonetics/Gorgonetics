/**
 * Published gene impacts: the settled output of the study, as a file.
 *
 * Once the community catalogue stopped turning up new magnitudes, the study's
 * answers became worth sharing as data in their own right. A release ships
 * one file per species under `assets/impacts/`, produced by
 * `pnpm impacts:publish` from the community catalogue alone, minus the
 * records listed in `tests/impacts/excluded.json`. Design:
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
 *
 * The file is public data for anyone's use, so it holds the values and what
 * is needed to apply them, nothing else. How the run went (corpus counts,
 * validation, coverage) goes to the run's summary instead: see `PublishRun`.
 */

import type { AttributeStudy, EffectSlot, Expression } from '#lib/utils/attributeStudy.js';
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
}

export interface PublishedBase {
  attribute: string;
  /** The baseline group: the breed, or the recorded breed inside a pool. */
  breed: string;
  value: number;
  /**
   * Swing genes whose dominant effect sits inside this base, as the study
   * folds them (see `buildEffectSlots`). A breed-locked swing gene is listed
   * only on its own breed's bases. A gene listed here may have no entry in
   * `swings`: its gap is then unknown, and so is the attribute of an animal
   * expressing it recessively. Omitted when none.
   */
  folded?: string[];
}

export interface PublishedImpactsFile {
  schema: number;
  species: string;
  /** When the run was made; informational, never compared. */
  generatedAt: string;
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
  /** The run's own counts, for its summary; none of them go in the file. */
  corpus: { considered: number; used: number; excluded: number };
  generatedAt: string;
}

/** How a publish run went: for the PR body and the job log, never for the file. */
export interface PublishRun {
  corpus: BuildInput['corpus'];
  /** The study's out-of-sample score over the corpus, pooled across attributes. */
  validation: { tested: number; exact: number };
  /** Gene effects the gene table declares, and how many of them are published. */
  slots: number;
  published: number;
}

const byKey =
  <T>(key: (item: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/** Build the file for one species from a finished study run. */
export function buildPublishedImpacts(input: BuildInput): { file: PublishedImpactsFile; run: PublishRun } {
  const slotByKey = new Map(input.slots.map((slot) => [slotKey(slot), slot]));
  const impacts: PublishedImpact[] = [];
  const swings: PublishedSwing[] = [];
  const bases: PublishedBase[] = [];
  let slots = 0;
  let publishedSlots = 0;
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
      });
    }
    slots += study.slots;
    publishedSlots += published;

    if (pooledSame && !pooledSame.has(study.attribute)) continue;
    // A breed-locked swing gene sits inside its own breed's base only.
    const foldedFor = (breed: string) =>
      (study.baselines.folded ?? [])
        .filter((gene) => {
          const owner = slotByKey.get(slotKey({ gene, expression: 'recessive' }))?.breed ?? '';
          return owner === '' || owner === breed;
        })
        .sort();
    for (const reading of study.baselines.readings) {
      if (reading.min === null || reading.min !== reading.max || reading.dissent !== 0) continue;
      const folded = foldedFor(reading.breed);
      bases.push({
        attribute: study.attribute,
        breed: reading.breed,
        value: reading.min,
        ...(folded.length > 0 ? { folded } : {}),
      });
    }
  }

  impacts.sort(byKey((i) => `${i.gene}:${i.expression}`));
  swings.sort(byKey((s) => s.gene));
  bases.sort(byKey((b) => `${b.attribute}\u0000${b.breed}`));

  return {
    file: {
      schema: PUBLISHED_IMPACTS_SCHEMA,
      species: input.species,
      generatedAt: input.generatedAt,
      impacts,
      swings,
      bases,
    },
    run: { corpus: input.corpus, validation, slots, published: publishedSlots },
  };
}

/**
 * The text written to disk: two-space JSON, but one line per entry so a
 * changed magnitude is a one-line diff.
 */
export function serializePublishedImpacts(file: PublishedImpactsFile): string {
  const rows = (items: readonly object[]): string =>
    items.length === 0 ? '[]' : `[\n${items.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`;
  return [
    '{',
    `  "schema": ${file.schema},`,
    `  "species": ${JSON.stringify(file.species)},`,
    `  "generatedAt": ${JSON.stringify(file.generatedAt)},`,
    `  "impacts": ${rows(file.impacts)},`,
    `  "swings": ${rows(file.swings)},`,
    `  "bases": ${rows(file.bases)}`,
    '}',
    '',
  ].join('\n');
}

/**
 * Whether two files say the same thing. The run's time is left out, so
 * rerunning over an unchanged corpus is not a change.
 */
export function samePublishedContent(a: PublishedImpactsFile, b: PublishedImpactsFile): boolean {
  const strip = (file: PublishedImpactsFile) => serializePublishedImpacts({ ...file, generatedAt: '' });
  return strip(a) === strip(b);
}

export interface PublishedChange {
  kind: 'impact' | 'swing' | 'base';
  key: string;
  before: number | null;
  after: number | null;
  /**
   * For an entry in both files, what else changed besides the value: its
   * declaration (`attribute`, `sign`, `breed`) or its `folded` list, as
   * `field: before → after`. Omitted when only the value changed.
   */
  detail?: string;
}

/**
 * Every entry that is new, changed or gone between two files, in file order.
 * An entry counts as changed when its value moved or when anything else it
 * records did, so this agrees with `samePublishedContent`.
 */
export function diffPublishedImpacts(
  before: PublishedImpactsFile | null,
  after: PublishedImpactsFile,
): PublishedChange[] {
  const changes: PublishedChange[] = [];
  const show = (v: unknown) => (Array.isArray(v) ? `[${v.join(', ')}]` : v === undefined ? '—' : String(v));
  const describe = (old: object, next: object, valueField: string): string | undefined => {
    const a = old as Record<string, unknown>;
    const b = next as Record<string, unknown>;
    const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => f !== valueField);
    const moved = fields.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));
    return moved.length > 0 ? moved.map((f) => `${f}: ${show(a[f])} → ${show(b[f])}`).join('; ') : undefined;
  };
  const compare = <T extends object>(kind: PublishedChange['kind'], key: (item: T) => string, valueField: keyof T) => {
    const value = (item: T) => item[valueField] as unknown as number;
    return (old: readonly T[], next: readonly T[]) => {
      const was = new Map(old.map((item) => [key(item), item]));
      const now = new Map(next.map((item) => [key(item), item]));
      for (const [k, item] of now) {
        const prev = was.get(k);
        if (!prev) {
          changes.push({ kind, key: k, before: null, after: value(item) });
          continue;
        }
        const detail = describe(prev, item, valueField as string);
        if (value(prev) !== value(item) || detail) {
          changes.push({ kind, key: k, before: value(prev), after: value(item), ...(detail ? { detail } : {}) });
        }
      }
      for (const [k, item] of was) if (!now.has(k)) changes.push({ kind, key: k, before: value(item), after: null });
    };
  };
  compare<PublishedImpact>(
    'impact',
    (i) => `${i.gene} ${i.expression}`,
    'magnitude',
  )(before?.impacts ?? [], after.impacts);
  compare<PublishedSwing>('swing', (s) => s.gene, 'gap')(before?.swings ?? [], after.swings);
  compare<PublishedBase>(
    'base',
    (b) => `${b.breed || '(any)'} ${b.attribute}`,
    'value',
  )(before?.bases ?? [], after.bases);
  return changes;
}

/** A Markdown summary of one species' run, for the PR body and the job log. */
export function summarizePublishedImpacts(
  before: PublishedImpactsFile | null,
  after: PublishedImpactsFile,
  run: PublishRun,
): string {
  const changes = diffPublishedImpacts(before, after);
  const { tested, exact } = run.validation;
  const lines = [
    `### ${after.species}`,
    '',
    `- Corpus: ${run.corpus.used} animals used of ${run.corpus.considered} catalogue entries, ${run.corpus.excluded} excluded by \`excluded.json\`.`,
    `- Published: ${after.impacts.length} effects and ${after.swings.length} swing gaps (${run.published} of ${run.slots} declared slots), ${after.bases.length} exact base values.`,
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
    lines.push('', '| Kind | Entry | Before | After | Also changed |', '| --- | --- | --- | --- | --- |');
    for (const c of [...changed, ...dropped]) {
      lines.push(`| ${c.kind} | ${c.key} | ${c.before} | ${c.after ?? '—'} | ${c.detail ?? ''} |`);
    }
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
const isSign = (v: unknown): v is 1 | -1 => v === 1 || v === -1;

function validImpact(e: Partial<PublishedImpact>): boolean {
  return (
    typeof e.gene === 'string' &&
    GENE_ID.test(e.gene) &&
    (e.expression === 'dominant' || e.expression === 'recessive') &&
    typeof e.attribute === 'string' &&
    isSign(e.sign) &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.magnitude)
  );
}

function validSwing(e: Partial<PublishedSwing>): boolean {
  return (
    typeof e.gene === 'string' &&
    GENE_ID.test(e.gene) &&
    typeof e.attribute === 'string' &&
    isSign(e.sign) &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.gap)
  );
}

function validBase(e: Partial<PublishedBase>): boolean {
  return (
    typeof e.attribute === 'string' &&
    typeof e.breed === 'string' &&
    Number.isInteger(e.value) &&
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
