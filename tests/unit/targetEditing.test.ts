import { describe, expect, it } from 'vitest';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import { parsedEffectColumns } from '#lib/utils/geneAnalysis.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import {
  changeBreed,
  countBest,
  gainsOver,
  isRowBest,
  nextVersion,
  toggleRow,
  withVersion,
} from '#lib/utils/targetEditing.js';
import { bestTarget } from '#lib/utils/targetGenome.js';

const { DOMINANT: D, MIXED: x, RECESSIVE: R, UNKNOWN: U } = GeneType;
const targetsOf = (entries: Record<string, Allele>) => new Map(Object.entries(entries));

function gene(dominant: string, recessive: string, breed = ''): ParsedGeneRecord {
  const d = parsedEffectColumns(dominant);
  const r = parsedEffectColumns(recessive);
  return {
    dominantAttribute: d.attribute,
    dominantSign: d.sign,
    recessiveAttribute: r.attribute,
    recessiveSign: r.sign,
    breed,
  };
}

const GENES = {
  '01A1': gene('Virility-', 'Temperament+'),
  '01A2': gene('Toughness+', 'None'),
  '01A3': gene('None', 'None'),
  '13A1': gene('None', 'Virility+', 'Kurbone'),
  '09A1': gene('Virility+', 'None', 'Standardbred'),
};
const ROW = ['01A1', '01A2', '01A3'];
const BEST = bestTarget(GENES);

describe('nextVersion', () => {
  const cycle = (better?: Allele) => {
    const first = nextVersion(undefined, better);
    const second = nextVersion(first, better);
    return [first, second, nextVersion(second, better)];
  };

  it('steps better, other, any', () => {
    expect(cycle(R)).toEqual(['R', 'D', undefined]);
    expect(cycle(D)).toEqual(['D', 'R', undefined]);
  });

  it('steps D, R, any without a better version', () => {
    expect(cycle()).toEqual(['D', 'R', undefined]);
  });
});

describe('withVersion', () => {
  it('sets and clears one gene without changing the original', () => {
    const before = targetsOf({ '01A1': R });
    expect([...withVersion(before, '01A2', D).keys()]).toEqual(['01A1', '01A2']);
    expect(withVersion(before, '01A1', undefined).size).toBe(0);
    expect(before.size).toBe(1);
  });
});

describe('toggleRow', () => {
  it('sets the best genes, then clears the row', () => {
    const set = toggleRow(targetsOf({ '01A1': D, '02A1': R }), ROW, BEST);
    expect(set).toEqual(targetsOf({ '01A1': R, '02A1': R, '01A2': D }));
    expect(isRowBest(set, ROW, BEST)).toBe(true);
    expect(toggleRow(set, ROW, BEST)).toEqual(targetsOf({ '02A1': R }));
  });

  it('keeps a gene with no better version when setting', () => {
    expect(toggleRow(targetsOf({ '01A3': R }), ROW, BEST).get('01A3')).toBe('R');
  });

  it('does nothing to a row with no better versions', () => {
    const targets = targetsOf({ '01A3': R });
    expect(toggleRow(targets, ['01A3'], BEST)).toEqual(targets);
  });
});

describe('changeBreed', () => {
  it("swaps one breed's genes for the best of another", () => {
    const kurbone = changeBreed(targetsOf({ '01A1': D }), GENES, 'Kurbone', bestTarget(GENES, 'Kurbone'));
    expect(kurbone).toEqual(targetsOf({ '01A1': D, '13A1': R }));
    const standardbred = changeBreed(kurbone, GENES, 'Standardbred', bestTarget(GENES, 'Standardbred'));
    expect(standardbred).toEqual(targetsOf({ '01A1': D, '09A1': D }));
    expect(changeBreed(standardbred, GENES, null, BEST)).toEqual(targetsOf({ '01A1': D }));
  });
});

describe('countBest', () => {
  it('counts the useful genes set to the better version', () => {
    expect(countBest(targetsOf({ '01A1': D, '01A2': D, '01A3': R }), BEST)).toEqual({ set: 1, useful: 2 });
  });
});

describe('gainsOver', () => {
  const sizes = {
    points: new Map([
      ['01A1:dominant', -2],
      ['01A1:recessive', 5],
    ]),
    coverage: new Map(),
  };

  it('counts the effect gained and the one lost', () => {
    // Mixed expresses dominant: Virility -2 goes, Temperament +5 comes.
    const { byAttribute, hidden } = gainsOver(new Map([['01A1', x]]), targetsOf({ '01A1': R }), GENES, sizes);
    expect(byAttribute.get('temperament')).toEqual({ points: 5, unmeasuredUp: 0, unmeasuredDown: 0 });
    expect(byAttribute.get('virility')).toEqual({ points: 2, unmeasuredUp: 0, unmeasuredDown: 0 });
    expect(hidden).toBe(0);
  });

  it('keeps unmeasured changes out of the points', () => {
    const up = gainsOver(new Map([['01A2', R]]), targetsOf({ '01A2': D }), GENES);
    expect(up.byAttribute.get('toughness')).toEqual({ points: 0, unmeasuredUp: 1, unmeasuredDown: 0 });
    const down = gainsOver(new Map([['01A2', x]]), targetsOf({ '01A2': R }), GENES);
    expect(down.byAttribute.get('toughness')).toEqual({ points: 0, unmeasuredUp: 0, unmeasuredDown: 1 });
  });

  it('counts nothing for a gene already expressed and reports hidden ones', () => {
    const result = gainsOver(
      new Map([
        ['01A1', R],
        ['01A2', U],
      ]),
      targetsOf({ '01A1': R, '01A2': D }),
      GENES,
    );
    expect(result.byAttribute.size).toBe(0);
    expect(result.hidden).toBe(1);
  });

  it("counts another breed's gene as doing nothing for the animal", () => {
    const targets = targetsOf({ '13A1': R });
    const loci = new Map([['13A1', R]]);
    expect(gainsOver(loci, targets, GENES).byAttribute.size).toBe(0);
    const off = gainsOver(loci, targets, GENES, undefined, (g) => g.breed === 'Kurbone');
    expect(off.byAttribute.get('virility')?.unmeasuredUp).toBe(1);
  });

  it("takes off the animal's own breed genes when the target is another breed's", () => {
    const table = { ...GENES, '09A1': gene('Toughness+', 'None', 'Standardbred') };
    const loci = new Map([['09A1', x]]);
    const other = (g: ParsedGeneRecord) => g.breed !== '' && g.breed !== 'Standardbred';
    const lost = gainsOver(loci, new Map(), table, undefined, other, 'Kurbone');
    expect(lost.byAttribute.get('toughness')?.unmeasuredDown).toBe(1);
    // The same breed, or generic genes only, takes nothing off.
    expect(gainsOver(loci, new Map(), table, undefined, other, 'Standardbred').byAttribute.size).toBe(0);
    expect(gainsOver(loci, new Map(), table, undefined, other).byAttribute.size).toBe(0);
  });
});
