import { describe, expect, it } from 'vitest';
import type { BaselineReading, EffectSlot } from '#lib/utils/attributeStudy.js';
import { isExactProjection, projectAttributes } from '#lib/utils/projectedAttributes.js';

const slot = (gene: string, expression: 'dominant' | 'recessive', sign: 1 | -1, over: Partial<EffectSlot> = {}) =>
  ({ gene, expression, attribute: 'toughness', sign, breed: '', ...over }) as EffectSlot;

const reading = (value: number, unresolved: string[] = [], over: Partial<BaselineReading> = {}): BaselineReading => ({
  breed: 'Kurbone',
  value,
  unresolved,
  min: unresolved.length === 0 ? value : null,
  max: unresolved.length === 0 ? value : null,
  support: 5,
  dissent: 0,
  dissenters: [],
  witnesses: [],
  ...over,
});

const SIZES: Record<string, number> = { '01A1:dominant': 3, '01A2:recessive': 5, '01A3:dominant': -2 };
const sizeOf = (s: EffectSlot) => SIZES[`${s.gene}:${s.expression}`];

const SLOTS = [
  slot('01A1', 'dominant', 1),
  slot('01A2', 'recessive', 1),
  slot('01A3', 'dominant', -1),
  slot('01A4', 'dominant', 1),
  slot('01A5', 'recessive', -1),
];

const project = (genes: Record<string, string>, over: Partial<Parameters<typeof projectAttributes>[0]> = {}) =>
  projectAttributes({
    genes,
    slots: SLOTS,
    pool: 'Kurbone',
    group: 'Kurbone',
    sizeOf,
    readings: new Map([['toughness', reading(40)]]),
    attributes: ['toughness'],
    ...over,
  })[0];

describe('projectAttributes', () => {
  it('adds the measured effects the animal expresses to an exact base', () => {
    // 01A1 D (+3), 01A2 R (+5), 01A3 x expresses dominant (−2); 01A4 R and 01A5 D express nothing.
    const p = project({ '01A1': 'D', '01A2': 'R', '01A3': 'x', '01A4': 'R', '01A5': 'D' });
    expect(p).toMatchObject({ raw: 46, value: 46, base: 'exact', known: 6, unknownPositive: 0, unknownNegative: 0 });
    expect(isExactProjection(p)).toBe(true);
  });

  it('counts unmeasured effects by sign instead of estimating them', () => {
    const p = project({ '01A1': 'R', '01A2': 'D', '01A3': 'R', '01A4': 'D', '01A5': 'R' });
    expect(p).toMatchObject({ raw: 40, unknownPositive: 1, unknownNegative: 1 });
    expect(isExactProjection(p)).toBe(false);
  });

  it('counts hidden loci apart and leaves them out', () => {
    const p = project({ '01A1': '?', '01A2': 'R', '01A3': 'R', '01A4': 'R', '01A5': 'D' });
    expect(p).toMatchObject({ raw: 45, hidden: 1 });
  });

  it('uses a lump reading when the animal expresses every slot inside it', () => {
    const readings = new Map([['toughness', reading(50, ['01A4:dominant'])]]);
    const genes = { '01A1': 'R', '01A2': 'D', '01A3': 'R', '01A4': 'D', '01A5': 'D' };
    expect(project(genes, { readings })).toMatchObject({ raw: 50, base: 'reading', unknownPositive: 0 });
    // Without 01A4 the lump does not apply, and nothing else gives a base.
    expect(project({ ...genes, '01A4': 'R' }, { readings })).toMatchObject({ raw: null, value: null, base: null });
  });

  it('falls back to a published base folded on the same swing genes', () => {
    const publishedBases = new Map([['toughness\u0000Kurbone', { value: 30, folded: [] }]]);
    const genes = { '01A1': 'D', '01A2': 'D', '01A3': 'R', '01A4': 'R', '01A5': 'D' };
    expect(project(genes, { readings: new Map(), publishedBases })).toMatchObject({ raw: 33, base: 'published' });
    const swing = [...SLOTS, slot('01B1', 'recessive', 1, { swing: true })];
    expect(project({ ...genes, '01B1': 'D' }, { readings: new Map(), publishedBases, slots: swing })).toMatchObject({
      raw: null,
    });
  });

  it('skips genes locked to another breed', () => {
    const slots = [...SLOTS, slot('01B2', 'dominant', 1, { breed: 'Paint' })];
    const p = project({ '01A1': 'R', '01A2': 'D', '01A3': 'R', '01A4': 'R', '01A5': 'D' }, { slots });
    expect(p).toMatchObject({ raw: 40, hidden: 0, unknownPositive: 0 });
  });

  it('keeps the raw sum but shows the value within 0–100', () => {
    const readings = new Map([['toughness', reading(99)]]);
    const p = project({ '01A1': 'D', '01A2': 'R', '01A3': 'R', '01A4': 'R', '01A5': 'D' }, { readings });
    expect(p).toMatchObject({ raw: 107, value: 100 });
  });
});
