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
    source: { commit: 'abc', considered: 10, used: 8, excluded: 1, corpusHash: 'h' },
    ...overrides,
  };
}

describe('buildPublishedImpacts', () => {
  const file = buildPublishedImpacts(input());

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
    expect(file.coverage.toughness).toEqual({ slots: 4, published: 0 });
  });

  it('publishes a swing gene only as its gap', () => {
    expect(file.swings).toEqual([
      { gene: '01A4', attribute: 'enthusiasm', sign: 1, breed: '', gap: 7, tier: 'direct', support: 3 },
    ]);
    expect(file.impacts.some((i) => i.gene === '01A4')).toBe(false);
  });

  it('publishes exact bases only, recording folded swing genes', () => {
    expect(file.bases).toEqual([
      { attribute: 'enthusiasm', breed: 'Paint', value: 12, support: 10, folded: ['01A4'] },
      { attribute: 'temperament', breed: 'Paint', value: 30, support: 10 },
    ]);
  });

  it('for a pooled species, publishes bases only where the breeds share one', () => {
    const pooled = buildPublishedImpacts(input({ sharedBase: { same: ['temperament'], different: ['enthusiasm'] } }));
    expect(pooled.bases.map((b) => b.attribute)).toEqual(['temperament']);
  });

  it('sums validation across attributes', () => {
    expect(file.validation).toEqual({ tested: 40, exact: 36 });
  });
});

describe('serializing and comparing', () => {
  it('round-trips through JSON', () => {
    const file = buildPublishedImpacts(input());
    expect(JSON.parse(serializePublishedImpacts(file))).toEqual(file);
  });

  it('writes one line per entry', () => {
    const text = serializePublishedImpacts(buildPublishedImpacts(input()));
    expect(text).toContain('\n    {"gene":"01A1","expression":"dominant",');
  });

  it('ignores the run time and commit when comparing', () => {
    const a = buildPublishedImpacts(input());
    const b = buildPublishedImpacts(
      input({ generatedAt: '2027-01-01T00:00:00Z', source: { ...a.source, commit: 'def' } }),
    );
    expect(samePublishedContent(a, b)).toBe(true);
    const c = buildPublishedImpacts(input({ source: { ...a.source, used: 9 } }));
    expect(samePublishedContent(a, c)).toBe(false);
  });
});

describe('diff and summary', () => {
  const before = buildPublishedImpacts(input());

  it('reports changed, new and dropped values', () => {
    const after = structuredClone(before);
    after.impacts[0].magnitude = -3;
    after.impacts.splice(1, 1);
    after.bases.push({ attribute: 'virility', breed: 'Paint', value: 40, support: 2 });
    expect(diffPublishedImpacts(before, after)).toEqual([
      { kind: 'impact', key: '01A1 dominant', before: -2, after: -3 },
      { kind: 'impact', key: '01A1 recessive', before: 5, after: null },
      { kind: 'base', key: 'Paint virility', before: null, after: 40 },
    ]);
    const summary = summarizePublishedImpacts(before, after);
    expect(summary).toContain('1 new, 1 changed, 1 dropped');
    expect(summary).toContain('| impact | 01A1 dominant | -2 | -3 |');
  });

  it('says so when nothing changed, and when there was no file before', () => {
    expect(summarizePublishedImpacts(before, before)).toContain('No value changed');
    expect(summarizePublishedImpacts(null, before)).toContain('First published file');
  });
});

describe('reading the file in the app', () => {
  const text = serializePublishedImpacts(buildPublishedImpacts(input()));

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
    const applied = applicablePublished(buildPublishedImpacts(input()), slots);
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
    const applied = applicablePublished(buildPublishedImpacts(input()), changed);
    expect(applied.points.size).toBe(0);
    expect(applied.retired).toEqual(['01A1:dominant', '01A1:recessive', '01A4:recessive']);
  });

  it('lists local findings that disagree with a published value', () => {
    const applied = applicablePublished(buildPublishedImpacts(input()), slots);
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
