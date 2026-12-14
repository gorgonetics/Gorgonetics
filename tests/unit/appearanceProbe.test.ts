import { describe, expect, it } from 'vitest';
import {
  checkAdditivity,
  checkBreed,
  checkDeterminism,
  type GeneMeta,
  type ProbeHorse,
  probeAppearance,
  singleGeneDiffs,
} from '#lib/utils/appearanceProbe.js';

const META = new Map<string, GeneMeta>([
  ['01A1', { category: 'Attributes', breed: '' }],
  ['03A1', { category: 'Scale', breed: '' }],
  ['03A2', { category: 'Scale', breed: '' }],
  ['08A1', { category: 'Horn', breed: '' }],
  ['12A1', { category: 'Scale', breed: 'Standardbred' }],
  ['16A1', { category: 'Scale', breed: 'Kurbone' }],
]);

const BASE_GENES = { '01A1': 'D', '03A1': 'D', '03A2': 'R', '08A1': 'D', '12A1': 'D', '16A1': 'R' };

function horse(
  id: string,
  genes: Record<string, string> = {},
  params: Record<string, number> = {},
  breed = 'Kurbone',
): ProbeHorse {
  return {
    id,
    breed,
    genes: { ...BASE_GENES, ...genes },
    params: { scalebody: 50, hashorn: 10, ...params },
    descriptorBreed: 'Kb',
  };
}

describe('checkBreed', () => {
  it('compares the genome breed code with the descriptor and skips unknown breeds', () => {
    const result = checkBreed([horse('a'), { ...horse('b'), descriptorBreed: 'Il' }, { ...horse('c'), breed: '' }]);
    expect(result).toEqual({ compared: 2, mismatches: [{ id: 'b', genomeBreed: 'Kb', descriptorBreed: 'Il' }] });
  });
});

describe('checkAdditivity', () => {
  it('counts a group identical on the category genes that reads the same', () => {
    const result = checkAdditivity([horse('a'), horse('b', { '01A1': 'R', '08A1': 'R' })], META, 'scalebody');
    expect(result).toEqual({ param: 'scalebody', category: 'Scale', groups: 1, consistent: 1, breaks: [] });
  });

  it('reports a group that disagrees', () => {
    const result = checkAdditivity([horse('a'), horse('b', {}, { scalebody: 60 })], META, 'scalebody');
    expect(result.breaks).toEqual([{ ids: ['a', 'b'], values: [50, 60] }]);
  });

  it("ignores another breed's genes but keeps the horse's own", () => {
    const sameOwn = checkAdditivity([horse('a'), horse('b', { '12A1': 'R' })], META, 'scalebody');
    expect(sameOwn.groups).toBe(1);
    const differentOwn = checkAdditivity([horse('a'), horse('b', { '16A1': 'D' })], META, 'scalebody');
    expect(differentOwn.groups).toBe(0);
  });

  it('skips a horse with an unknown gene in the projection and never groups two breeds', () => {
    const result = checkAdditivity(
      [horse('a'), horse('b', { '03A1': '?' }), horse('c', {}, {}, 'Ilmarian')],
      META,
      'scalebody',
    );
    expect(result.groups).toBe(0);
  });
});

describe('singleGeneDiffs', () => {
  it('lists what changed when two horses differ at one appearance gene', () => {
    const diffs = singleGeneDiffs([horse('a'), horse('b', { '03A1': 'R' }, { scalebody: 55, hashorn: 20 })], META);
    expect(diffs).toEqual([
      {
        gene: '03A1',
        category: 'Scale',
        ids: ['a', 'b'],
        changed: ['hashorn', 'scalebody'],
        outsidePrior: ['hashorn'],
      },
    ]);
  });

  it('ignores attribute genes and other breeds, and rejects two differences or an unknown', () => {
    expect(singleGeneDiffs([horse('a'), horse('b', { '01A1': 'R', '12A1': 'R', '08A1': 'R' })], META)).toHaveLength(1);
    expect(singleGeneDiffs([horse('a'), horse('b', { '03A1': 'R', '08A1': 'R' })], META)).toEqual([]);
    expect(singleGeneDiffs([horse('a'), horse('b', { '03A1': 'R', '03A2': '?' })], META)).toEqual([]);
  });
});

describe('checkDeterminism', () => {
  it('flags a genome seen with two different descriptors', () => {
    const breaks = checkDeterminism({ a: 'g1', b: 'g1', c: 'g2', d: 'g2' }, { a: 'k1', b: 'k2', c: 'k3', d: 'k3' });
    expect(breaks).toEqual([{ genomeKey: 'g1', ids: ['a', 'b'], descriptorKeys: ['k1', 'k2'] }]);
  });
});

describe('probeAppearance', () => {
  it('lists unmapped parameters and the range of each', () => {
    const report = probeAppearance([horse('a', {}, { deformitylegs: 3 }), horse('b', {}, { deformitylegs: 9 })], META);
    expect(report.unmapped).toEqual(['deformitylegs']);
    expect(report.ranges.find((r) => r.param === 'deformitylegs')).toEqual({
      param: 'deformitylegs',
      min: 3,
      max: 9,
      distinct: 2,
    });
  });
});
