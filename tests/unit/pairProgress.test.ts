import { describe, expect, it } from 'vitest';
import { GeneType } from '#lib/types/index.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import {
  lowerValues,
  offspringVerdict,
  pairAdvice,
  pairProgress,
  rankPairs,
  scorePair,
} from '#lib/utils/pairProgress.js';
import type { PetLoci } from '#lib/utils/petLoci.js';

const { DOMINANT: D, MIXED: x, RECESSIVE: R, UNKNOWN: U } = GeneType;
const loci = (...types: GeneType[]): PetLoci => new Map(types.map((t, i) => [`01A${i + 1}`, t]));
const target = (n: number): Map<string, Allele> => new Map(Array.from({ length: n }, (_, i) => [`01A${i + 1}`, R]));
/** Gene 01A1 is worth 1, 01A2 is worth 2, and so on. */
const worth = (gene: string) => Number(gene.slice(3));

describe('pairProgress', () => {
  const progress = pairProgress(
    target(7),
    loci(R, x, x, D, D, U, x),
    loci(R, x, D, D, D, R, R),
    new Map([
      [8, loci(D, D, D, x, D, D, D)],
      [9, loci(D, D, R, R, D, D, D)],
    ]),
    worth,
  );

  it('gives each gene its state', () => {
    expect([...progress.genes.values()].map((g) => g.state)).toEqual([
      'done',
      'both-can-pass',
      'one-can-pass',
      'in-stable',
      'nobody',
      'unknown',
      'both-can-pass',
    ]);
    expect(progress.counts).toEqual({
      done: 1,
      'both-can-pass': 2,
      'one-can-pass': 1,
      'in-stable': 1,
      nobody: 1,
      unknown: 1,
    });
  });

  it('orders both lists by worth and names who has a missing gene', () => {
    expect(progress.breedNext.map((g) => g.gene)).toEqual(['01A7', '01A2']);
    expect(progress.bringIn.map((g) => g.gene)).toEqual(['01A5', '01A4']);
    expect(progress.bringIn[1].holders).toEqual([
      { id: 9, copies: 2 },
      { id: 8, copies: 1 },
    ]);
    expect(progress.genes.get('01A6')).toMatchObject({ sire: null, dam: 2 });
  });
});

describe('pairAdvice', () => {
  const none = { done: 0, 'both-can-pass': 0, 'one-can-pass': 0, 'in-stable': 0, nobody: 0, unknown: 0 };

  it('puts collecting before finishing', () => {
    const text = pairAdvice({ ...none, 'both-can-pass': 9, 'in-stable': 2, nobody: 1 });
    expect(text).toMatch(/^Collect first: 3 target genes are in neither parent \(2 in another stabled pet, 1 in no/);
    expect(text).toContain('sets finished genes back to one copy');
  });

  it('then finishes, then waits for a second generation, then is finished', () => {
    expect(pairAdvice({ ...none, 'both-can-pass': 4, 'one-can-pass': 1 })).toBe(
      'Breed this pair: a foal can finish 4 genes. 1 more gene can only come from one parent, so it needs a second generation.',
    );
    expect(pairAdvice({ ...none, 'one-can-pass': 2 })).toMatch(/^Only one parent has 2 target genes/);
    expect(pairAdvice({ ...none, done: 5 })).toMatch(/^Finished/);
    expect(pairAdvice(none)).toMatch(/no genes yet/);
  });

  it('does not call a pair with hidden genes finished', () => {
    const text = pairAdvice({ ...none, done: 5, unknown: 1 });
    expect(text).not.toMatch(/^Finished/);
    expect(text).toContain('1 gene cannot be judged');
    expect(pairAdvice({ ...none, unknown: 3 })).toBe(
      'No advice yet. 3 genes cannot be judged, because a genome hides them.',
    );
  });
});

describe('scorePair and rankPairs', () => {
  it('weighs what an offspring can finish and counts what it undoes', () => {
    //                      done  .25*2  .5*3  undone  nothing  hidden
    const score = scorePair(target(6), loci(R, x, R, R, D, U), loci(R, x, x, D, x, R), worth);
    expect(score).toEqual({ gain: 0.25 * 2 + 0.5 * 3, undone: 1, done: 1, hidden: 1 });
  });

  it('puts the most worth first, then the fewest genes undone, and skips an animal with no genome', () => {
    const all = new Map([
      [1, loci(x, R)],
      [2, loci(x, D)],
      [3, loci(x, x)],
      [4, loci(x, D)],
    ]);
    const ranked = rankPairs(target(2), [1, 2], [3, 4, 5], all, () => worth);
    expect(ranked.map((p) => [p.sire, p.dam, p.undone])).toEqual([
      [1, 3, 0],
      [2, 3, 0],
      [2, 4, 0],
      [1, 4, 1],
    ]);
  });
});

describe('offspringVerdict', () => {
  it('keeps an offspring worth more than the parent and lists the changes', () => {
    //                                   +3 of 01A3, half of 01A2, minus 01A1, hidden 01A4
    const v = offspringVerdict(target(4), loci(x, x, R, U), loci(R, D, D, R), loci(D, D, R, R), worth);
    expect(v).toEqual({ finished: ['01A3'], lost: ['01A1'], gone: [], gain: 3 + 1 - 0.5, hidden: 1, keep: true });
  });

  it('does not keep one that gains nothing, and warns when the pair loses a gene', () => {
    expect(offspringVerdict(target(1), loci(D), loci(R), loci(D), worth)).toMatchObject({
      gone: ['01A1'],
      keep: false,
    });
    expect(offspringVerdict(target(1), loci(R), loci(R), loci(R), worth).keep).toBe(false);
  });

  it('gives no verdict when every gene is hidden', () => {
    expect(offspringVerdict(target(1), loci(U), loci(R), loci(R), worth).keep).toBeNull();
  });
});

describe('lowerValues', () => {
  it('takes the lower reading and ignores values nobody recorded', () => {
    const a = { attributes_measured: true, toughness: 80, virility: 40 };
    const b = { attributes_measured: true, toughness: 60, virility: 90 };
    const guess = { attributes_measured: false, toughness: 50, virility: 50 };
    expect(lowerValues(['toughness', 'virility'], [a, b])).toEqual({ toughness: 60, virility: 40 });
    expect(lowerValues(['toughness'], [a, guess])).toEqual({ toughness: 80 });
    expect(lowerValues(['toughness'], [guess])).toEqual({});
  });
});
