import { describe, expect, it } from 'vitest';
import type { AttributeStudy, BaselineReading, EffectSlot, StudyFinding } from '#lib/utils/attributeStudy.js';
import {
  applicablePublished,
  type BuildInput,
  buildPublishedImpacts,
  diffPublishedImpacts,
  parsePublishedImpacts,
  publishedDisputes,
  samePublishedContent,
  serializePublishedImpacts,
  summarizePublishedImpacts,
} from '#lib/utils/publishedImpacts.js';

function finding(overrides: Partial<StudyFinding> & Pick<StudyFinding, 'gene' | 'magnitude'>): StudyFinding {
  return {
    expression: 'dominant',
    attribute: 'toughness',
    tier: 'direct',
    depth: 0,
    support: 3,
    dissent: 0,
    witnesses: [],
    ...overrides,
  };
}

function reading(overrides: Partial<BaselineReading> & Pick<BaselineReading, 'breed' | 'value'>): BaselineReading {
  return {
    unresolved: [],
    min: overrides.value,
    max: overrides.value,
    support: 10,
    dissent: 0,
    dissenters: [],
    witnesses: [],
    ...overrides,
  };
}

function study(attribute: string, findings: StudyFinding[], readings: BaselineReading[] = [], folded?: string[]) {
  return {
    attribute,
    slots: 4,
    findings,
    contradictions: [],
    geneDoubts: [],
    validation: { tested: 10, exact: 9, stabledTested: 0, stabledExact: 0, suspects: [] },
    contributors: 5,
    baselines: { readings, offsets: [], ...(folded ? { folded } : {}) },
  } as unknown as AttributeStudy;
}

const slots: EffectSlot[] = [
  { gene: '01A1', expression: 'dominant', attribute: 'virility', sign: -1, breed: '' },
  { gene: '01A1', expression: 'recessive', attribute: 'temperament', sign: 1, breed: '' },
  { gene: '01A2', expression: 'dominant', attribute: 'toughness', sign: -1, breed: 'Paint' },
  { gene: '01A4', expression: 'recessive', attribute: 'enthusiasm', sign: 1, breed: '', swing: true },
];

function input(overrides: Partial<BuildInput> = {}): BuildInput {
  return {
    species: 'horse',
    studies: [
      study('virility', [finding({ gene: '01A1', attribute: 'virility', magnitude: -2 })]),
      study(
        'temperament',
        [finding({ gene: '01A1', expression: 'recessive', attribute: 'temperament', magnitude: 5 })],
        [reading({ breed: 'Paint', value: 30 }), reading({ breed: 'Calico', value: 20, min: 18, max: 20 })],
      ),
      study(
        'enthusiasm',
        [finding({ gene: '01A4', expression: 'recessive', attribute: 'enthusiasm', magnitude: 7, swing: true })],
        [reading({ breed: 'Paint', value: 12 })],
        ['01A4'],
      ),
      study('toughness', [finding({ gene: '01A2', magnitude: -3, dissent: 1 })]),
    ],
    slots,
    sharedBase: null,
    generatedAt: '2026-12-17T00:00:00Z',
    corpus: { considered: 10, used: 8, excluded: 1 },
    ...overrides,
  };
}

describe('buildPublishedImpacts', () => {
  const { file, run } = buildPublishedImpacts(input());

  it('keeps both expressions of a gene as separate entries, with their declarations', () => {
    expect(file.impacts).toEqual([
      expect.objectContaining({ gene: '01A1', expression: 'dominant', attribute: 'virility', sign: -1, magnitude: -2 }),
      expect.objectContaining({
        gene: '01A1',
        expression: 'recessive',
        attribute: 'temperament',
        sign: 1,
        magnitude: 5,
      }),
    ]);
  });

  it('leaves out a finding with any dissent', () => {
    expect(file.impacts.some((i) => i.gene === '01A2')).toBe(false);
    expect(run).toMatchObject({ slots: 16, published: 3 });
  });

  it('publishes a swing gene only as its gap', () => {
    expect(file.swings).toEqual([{ gene: '01A4', attribute: 'enthusiasm', sign: 1, breed: '', gap: 7 }]);
    expect(file.impacts.some((i) => i.gene === '01A4')).toBe(false);
  });

  it('publishes exact bases only, recording folded swing genes', () => {
    expect(file.bases).toEqual([
      { attribute: 'enthusiasm', breed: 'Paint', value: 12, folded: ['01A4'] },
      { attribute: 'temperament', breed: 'Paint', value: 30 },
    ]);
  });

  it('lists a breed-locked swing gene as folded only on its own breed', () => {
    const { file: locked } = buildPublishedImpacts(
      input({
        slots: [
          ...slots,
          { gene: '01A6', expression: 'recessive', attribute: 'enthusiasm', sign: 1, breed: 'Paint', swing: true },
        ],
        studies: [
          study(
            'enthusiasm',
            [],
            [reading({ breed: 'Paint', value: 12 }), reading({ breed: 'Calico', value: 10 })],
            ['01A4', '01A6'],
          ),
        ],
      }),
    );
    expect(locked.bases).toEqual([
      { attribute: 'enthusiasm', breed: 'Calico', value: 10, folded: ['01A4'] },
      { attribute: 'enthusiasm', breed: 'Paint', value: 12, folded: ['01A4', '01A6'] },
    ]);
  });

  it('for a pooled species, publishes bases only where the breeds share one', () => {
    const { file: pooled } = buildPublishedImpacts(
      input({ sharedBase: { same: ['temperament'], different: ['enthusiasm'] } }),
    );
    expect(pooled.bases.map((b) => b.attribute)).toEqual(['temperament']);
  });

  it('sums validation across attributes, for the summary only', () => {
    expect(run.validation).toEqual({ tested: 40, exact: 36 });
  });

  it('keeps how the run went out of the file', () => {
    expect(Object.keys(file)).toEqual(['schema', 'species', 'generatedAt', 'impacts', 'swings', 'bases']);
    expect(Object.keys(file.impacts[0])).toEqual(['gene', 'expression', 'attribute', 'sign', 'breed', 'magnitude']);
  });
});

describe('serializing and comparing', () => {
  it('round-trips through JSON', () => {
    const { file } = buildPublishedImpacts(input());
    expect(JSON.parse(serializePublishedImpacts(file))).toEqual(file);
  });

  it('writes one line per entry', () => {
    const text = serializePublishedImpacts(buildPublishedImpacts(input()).file);
    expect(text).toContain('\n    {"gene":"01A1","expression":"dominant",');
  });

  it('ignores the run time and corpus counts when comparing', () => {
    const { file: a } = buildPublishedImpacts(input());
    const { file: b } = buildPublishedImpacts(
      input({ generatedAt: '2027-01-01T00:00:00Z', corpus: { considered: 11, used: 9, excluded: 1 } }),
    );
    expect(samePublishedContent(a, b)).toBe(true);
    const c = structuredClone(a);
    c.impacts[0].magnitude = -3;
    expect(samePublishedContent(a, c)).toBe(false);
  });
});

describe('diff and summary', () => {
  const { file: before, run } = buildPublishedImpacts(input());

  it('reports changed, new and dropped values', () => {
    const after = structuredClone(before);
    after.impacts[0].magnitude = -3;
    after.impacts.splice(1, 1);
    after.bases.push({ attribute: 'virility', breed: 'Paint', value: 40 });
    expect(diffPublishedImpacts(before, after)).toEqual([
      { kind: 'impact', key: '01A1 dominant', before: -2, after: -3 },
      { kind: 'impact', key: '01A1 recessive', before: 5, after: null },
      { kind: 'base', key: 'Paint virility', before: null, after: 40 },
    ]);
    const summary = summarizePublishedImpacts(before, after, run);
    expect(summary).toContain('1 new, 1 changed, 1 dropped');
    expect(summary).toContain('| impact | 01A1 dominant | -2 | -3 |  |');
  });

  it('reports an entry whose declaration or folded list changed, even at the same value', () => {
    const after = structuredClone(before);
    after.impacts[0].attribute = 'toughness';
    after.bases[0].folded = ['01A4', '01C3'];
    expect(samePublishedContent(before, after)).toBe(false);
    expect(diffPublishedImpacts(before, after)).toEqual([
      { kind: 'impact', key: '01A1 dominant', before: -2, after: -2, detail: 'attribute: virility → toughness' },
      { kind: 'base', key: 'Paint enthusiasm', before: 12, after: 12, detail: 'folded: [01A4] → [01A4, 01C3]' },
    ]);
    const summary = summarizePublishedImpacts(before, after, run);
    expect(summary).not.toContain('No value changed');
    expect(summary).toContain('0 new, 2 changed, 0 dropped');
    expect(summary).toContain('need a look before merging');
  });

  it('says so when nothing changed, and when there was no file before', () => {
    expect(summarizePublishedImpacts(before, before, run)).toContain('No value changed');
    expect(summarizePublishedImpacts(null, before, run)).toContain('First published file');
  });
});

describe('reading the file in the app', () => {
  const text = serializePublishedImpacts(buildPublishedImpacts(input()).file);

  it('parses a file it wrote', () => {
    expect(parsePublishedImpacts(text, 'horse')).toEqual(JSON.parse(text));
  });

  it('refuses another species, another schema, and any malformed entry', () => {
    expect(parsePublishedImpacts(text, 'beewasp')).toBeNull();
    expect(parsePublishedImpacts(text.replace('"schema": 1', '"schema": 2'), 'horse')).toBeNull();
    expect(parsePublishedImpacts(text.replace('"magnitude":-2', '"magnitude":"-2"'), 'horse')).toBeNull();
    expect(parsePublishedImpacts('not json', 'horse')).toBeNull();
  });

  it('applies entries whose declaration still matches, swings as gap and zero', () => {
    const applied = applicablePublished(buildPublishedImpacts(input()).file, slots);
    expect([...applied.points]).toEqual([
      ['01A1:dominant', -2],
      ['01A1:recessive', 5],
      ['01A4:recessive', 7],
      ['01A4:dominant', 0],
    ]);
    expect(applied.values.get('01A4:recessive')).toBe(7);
    expect([...applied.slots]).toEqual([
      ['01A1:dominant', 'virility'],
      ['01A1:recessive', 'temperament'],
      ['01A4:recessive', 'enthusiasm'],
    ]);
    expect(applied.retired).toEqual([]);
  });

  it('retires an entry whose attribute, sign, breed or swing status changed', () => {
    const changed: EffectSlot[] = [
      { ...slots[0], attribute: 'toughness' },
      { ...slots[1], sign: -1 },
      slots[2],
      { gene: '01A4', expression: 'recessive', attribute: 'enthusiasm', sign: 1, breed: '' },
    ];
    const applied = applicablePublished(buildPublishedImpacts(input()).file, changed);
    expect(applied.points.size).toBe(0);
    expect(applied.retired).toEqual(['01A1:dominant', '01A1:recessive', '01A4:recessive']);
  });

  it('lists local findings that disagree with a published value', () => {
    const applied = applicablePublished(buildPublishedImpacts(input()).file, slots);
    const local = [
      study('virility', [finding({ gene: '01A1', attribute: 'virility', magnitude: -3 })]),
      study('enthusiasm', [
        finding({ gene: '01A4', expression: 'recessive', attribute: 'enthusiasm', magnitude: 7, swing: true }),
      ]),
    ];
    expect(publishedDisputes(local, applied)).toEqual([
      expect.objectContaining({ gene: '01A1', expression: 'dominant', published: -2, local: -3, swing: false }),
    ]);
  });
});
