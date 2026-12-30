import { describe, expect, it } from 'vitest';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  attributeChanges,
  changeAgainst,
  countDistribution,
  foalVerdict,
  forecastGenes,
  geneList,
  lowerValues,
  missingGenes,
  oneIn,
  percent,
  percentile,
  rankPairs,
  shownOver,
  signed,
  summarise,
  targetEffect,
} from '#lib/utils/foalOutlook.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';

const { DOMINANT: D, MIXED: x, RECESSIVE: R, UNKNOWN: U } = GeneType;
const plus = (version: 'dominant' | 'recessive', attribute: string): ParsedGeneRecord => ({
  dominantAttribute: version === 'dominant' ? attribute : null,
  dominantSign: version === 'dominant' ? '+' : null,
  recessiveAttribute: version === 'recessive' ? attribute : null,
  recessiveSign: version === 'recessive' ? '+' : null,
  breed: '',
});
const GENES = {
  '01A1': plus('recessive', 'toughness'),
  '01A2': plus('dominant', 'toughness'),
  '01A3': plus('recessive', 'virility'),
};
const IDS = Object.keys(GENES);
const SIZES: AttributeMagnitudes = {
  points: new Map([
    ['01A1:recessive', 8],
    ['01A2:dominant', 4],
  ]),
  coverage: new Map(),
};
const TARGET = new Map<string, Allele>([
  ['01A1', R],
  ['01A2', D],
  ['01A3', R],
]);
const loci = (...types: GeneType[]): PetLoci => new Map(types.map((t, i) => [IDS[i], t]));
const forecast = (sire: PetLoci, dam: PetLoci) => forecastGenes(TARGET, sire, dam);

describe('forecastGenes', () => {
  it('gives the odds of no copy, one copy and breeding true for every cross', () => {
    const odds = (sire: GeneType, dam: GeneType) =>
      forecastGenes(new Map([['01A1', R]]), loci(sire), loci(dam))[0].foal;
    expect(odds(R, R)).toEqual([0, 0, 1]);
    expect(odds(R, x)).toEqual([0, 0.5, 0.5]);
    expect(odds(x, x)).toEqual([0.25, 0.5, 0.25]);
    expect(odds(R, D)).toEqual([0, 1, 0]);
    expect(odds(x, D)).toEqual([0.5, 0.5, 0]);
    expect(odds(U, R)).toBeNull();
  });

  it('tells a gain from a loss for each parent', () => {
    const [mixed, , hidden] = forecast(loci(R, D, U), loci(x, D, R));
    expect([changeAgainst(mixed, 'sire'), changeAgainst(mixed, 'dam')]).toEqual(['lose', 'gain']);
    expect(changeAgainst(hidden, 'dam')).toBe('hidden');
  });
});

describe('counts', () => {
  it('adds up independent chances exactly', () => {
    expect(countDistribution([])).toEqual([1]);
    expect(countDistribution([1, 0.5, 0, 0.5])).toEqual([0, 0.25, 0.5, 0.25]);
    const many = countDistribution(new Array(200).fill(0.25));
    expect(many.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(many.reduce((sum, p, k) => sum + p * k, 0)).toBeCloseTo(50, 8);
  });

  it('finds the count a share of foals do not exceed', () => {
    const dist = [0, 0.25, 0.5, 0.25];
    expect([percentile(dist, 0.1), percentile(dist, 0.5), percentile(dist, 0.9)]).toEqual([1, 2, 3]);
  });

  it('compares the foal with both parents over the genes both show', () => {
    const summary = summarise(forecast(loci(R, x, U), loci(x, x, R)));
    expect(summary).toMatchObject({
      compared: 2,
      hidden: 1,
      sire: { breedsTrue: 1, oneCopy: 1, noCopy: 0 },
      dam: { breedsTrue: 0, oneCopy: 2, noCopy: 0 },
      foal: { breedsTrue: 0.75, oneCopy: 1, noCopy: 0.25 },
    });
    // More than one gene: 0.5 × 0.25. More than none: 1 − 0.5 × 0.75.
    expect(summary.beats).toEqual({ sire: 0.125, dam: 0.625 });
  });
});

describe('gene lists', () => {
  const worthOf = (gene: string) => (gene === '01A1' ? 8 : 1);

  it('totals the genes that can be gained and lost against one parent', () => {
    const genes = forecast(loci(x, D, R), loci(R, R, x));
    const gain = geneList(genes, 'sire', 'gain', GENES, worthOf, SIZES);
    expect(gain).toMatchObject({ expected: 0.5, points: 4 });
    expect(gain.genes).toMatchObject([
      { gene: '01A1', chance: 0.5, effects: [{ attribute: 'toughness', points: 8, up: true }] },
    ]);
    const lose = geneList(genes, 'sire', 'lose', GENES, worthOf, SIZES);
    expect(lose.genes.map((g) => [g.gene, g.chance])).toEqual([
      ['01A2', 1],
      ['01A3', 0.5],
    ]);
    // The unmeasured gene adds no points.
    expect(lose).toMatchObject({ expected: 1.5, points: 4 });
  });

  it('names who has a gene neither parent has, those that breed true first', () => {
    const others = new Map([
      [7, loci(x, D, D)],
      [8, loci(R, D, D)],
    ]);
    const missing = missingGenes(forecast(loci(D, D, D), loci(D, D, D)), others, GENES, worthOf, SIZES);
    expect(missing.map((g) => [g.gene, g.holders.map((h) => h.id)])).toEqual([
      ['01A1', [8, 7]],
      ['01A3', []],
    ]);
  });

  it('marks an effect with no known size', () => {
    expect(targetEffect(GENES['01A3'], '01A3', R, SIZES)).toEqual([{ attribute: 'virility', points: null, up: true }]);
    expect(targetEffect(GENES['01A2'], '01A2', R, SIZES)).toEqual([{ attribute: 'toughness', points: -4, up: false }]);
  });
});

describe('attributeChanges', () => {
  const changes = (sire: PetLoci, dam: PetLoci) => attributeChanges(IDS, GENES, TARGET, sire, dam, SIZES);

  it('counts what shows: a recessive effect needs two copies', () => {
    const row = changes(loci(x, D, D), loci(x, D, D)).get('toughness');
    expect(row).toMatchObject({ over: { sire: 2, dam: 2 }, breedsTrue: { sire: 2, dam: 2 }, unmeasured: 0 });
    expect(row?.spread).toBeCloseTo(8 * Math.sqrt(0.25 * 0.75));
    expect(changes(loci(R, D, D), loci(D, D, D)).get('toughness')?.over).toEqual({ sire: -8, dam: 0 });
  });

  it('separates breeding true from showing', () => {
    const row = changes(loci(D, x, D), loci(D, x, D)).get('toughness');
    expect(row?.over.sire).toBe(-1);
    expect(row?.breedsTrue.sire).toBe(1);
  });

  it('leaves unmeasured effects out of the points and counts them', () => {
    expect(changes(loci(D, D, x), loci(D, D, x)).get('virility')).toMatchObject({ over: { sire: 0 }, unmeasured: 1 });
  });

  it('compares what two animals show', () => {
    expect(shownOver(IDS, GENES, loci(R, x, R), loci(x, D, D), SIZES)).toEqual({
      changes: new Map([['toughness', 8]]),
      unmeasured: 1,
    });
  });
});

describe('rankPairs', () => {
  it('puts the best chance of a better foal first, and skips unread genomes', () => {
    const byId = new Map([
      [1, loci(R, D, x)],
      [2, loci(D, R, D)],
      [3, loci(R, D, x)],
    ]);
    const pairs = rankPairs(TARGET, [2, 1, 9], [3], byId, (gene) => (gene === '01A1' ? 8 : 0));
    expect(pairs.map((p) => p.sire)).toEqual([1, 2]);
    expect(pairs[0]).toMatchObject({
      beats: 0.25,
      maleBeats: 0.25,
      femaleBeats: 0.25,
      foal: 2.25,
      gained: 0.25,
      lost: 0,
      points: 0,
    });
    // Two finished genes of the female are lost in every foal, and none can be gained.
    expect(pairs[1]).toMatchObject({ beats: 0, foal: 0, gained: 0, lost: 1 });
  });
});

describe('foalVerdict', () => {
  it('lists genes gained, lost and gone from the pair', () => {
    const verdict = foalVerdict(TARGET, loci(R, R, D), loci(x, D, x), loci(D, R, D));
    expect(verdict).toMatchObject({
      gained: ['01A1'],
      lost: ['01A2'],
      gone: ['01A2', '01A3'],
      copies: -2,
      keep: false,
    });
  });

  it('breaks a tie by copies, and cannot tell when all is hidden', () => {
    expect(foalVerdict(TARGET, loci(x, D, D), loci(D, D, D), loci(D, D, D)).keep).toBe(true);
    expect(foalVerdict(TARGET, loci(U, U, U), loci(D, D, D), loci(D, D, D))).toMatchObject({ keep: null, hidden: 3 });
  });
});

describe('text', () => {
  it('rounds, signs and words chances', () => {
    expect([signed(1.26), signed(-0.04), signed(-3)]).toEqual(['+1.3', '0', '−3']);
    expect([percent(0), percent(0.004), percent(0.166), percent(0.996), percent(1)]).toEqual([
      '0%',
      'under 1%',
      '17%',
      'over 99%',
      '100%',
    ]);
    expect([oneIn(0.17), oneIn(0.0002), oneIn(0.9), oneIn(0)]).toEqual([
      'about 1 in 6',
      'about 1 in 5,000',
      null,
      null,
    ]);
  });
});

describe('lowerValues', () => {
  it('takes the lower recorded value and skips unrecorded parents', () => {
    const measured = { attributes_measured: true, toughness: 80, virility: 40 };
    const other = { attributes_measured: true, toughness: 60 };
    expect(lowerValues(['toughness', 'virility'], [measured, other])).toEqual({ toughness: 60, virility: 40 });
    expect(lowerValues(['toughness'], [{ attributes_measured: false }])).toEqual({});
  });
});
