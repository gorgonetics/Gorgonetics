import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { GeneType } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import { parsedEffectColumns } from '#lib/utils/geneAnalysis.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import {
  allelesToGo,
  animalProgress,
  bestTarget,
  betterVersion,
  chromosomeProgress,
  closerThan,
  decodeTargets,
  encodeTargets,
  genesInScope,
  geneWorth,
  locusStatus,
  pairOutlook,
  targetCopies,
  targetFromPet,
  targetGains,
} from '#lib/utils/targetGenome.js';

const { DOMINANT: D, MIXED: x, RECESSIVE: R, UNKNOWN: U } = GeneType;
const loci = (entries: Record<string, GeneType>): PetLoci => new Map(Object.entries(entries));
const targetsOf = (entries: Record<string, Allele>) => new Map(Object.entries(entries));

/** A gene from its two effects as the templates write them. */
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

const sizes = (points: Record<string, number>): AttributeMagnitudes => ({
  points: new Map(Object.entries(points)),
  coverage: new Map(),
});

const GENES = {
  '02A1': gene('Toughness+', 'None'),
  '01A2': gene('Virility-', 'Temperament+'),
  '01A1': gene('None', 'Toughness-'),
  '01A3': gene('None', 'None'),
  '13A1': gene('None', 'Virility+', 'Kurbone'),
  '09A1': gene('None', 'Virility+', 'Standardbred'),
};

describe('stored form', () => {
  it('round-trips in genome order', () => {
    const json = encodeTargets(targetsOf({ '02A1': D, '01A1': R }));
    expect(json).toBe('{"01A1":"R","02A1":"D"}');
    expect([...(decodeTargets(json) ?? [])]).toEqual([
      ['01A1', 'R'],
      ['02A1', 'D'],
    ]);
  });

  it('refuses anything but D and R', () => {
    for (const bad of ['x', '?', '', null]) {
      expect(() => encodeTargets(new Map([['01A1', bad as Allele]]))).toThrow(/must be D or R/);
      expect(decodeTargets(JSON.stringify({ '01A1': bad }))).toBeNull();
    }
    for (const bad of ['[]', 'null', '{', 7]) expect(decodeTargets(bad)).toBeNull();
  });
});

describe('genesInScope', () => {
  it('takes the generic genes, plus one breed when given', () => {
    expect(genesInScope(GENES)).toEqual(['01A1', '01A2', '01A3', '02A1']);
    expect(genesInScope(GENES, 'Kurbone')).toEqual(['01A1', '01A2', '01A3', '02A1', '13A1']);
  });
});

describe('bestTarget', () => {
  it('takes the better version and leaves out genes with none', () => {
    expect([...bestTarget(GENES)]).toEqual([
      ['01A1', 'D'],
      ['01A2', 'R'],
      ['02A1', 'D'],
    ]);
    expect(bestTarget(GENES, 'Kurbone').get('13A1')).toBe('R');
  });

  it('weighs a trade between attributes by measured size', () => {
    const trade = gene('Toughness+', 'Virility+');
    expect(betterVersion(trade, '01A1')).toBeNull();
    expect(betterVersion(trade, '01A1', sizes({ '01A1:dominant': 3, '01A1:recessive': 5 }))).toBe('R');
  });

  /** A species' genes as the app ships them. */
  function bundled(species: string): Record<string, ParsedGeneRecord> {
    const dir = resolve('assets', species);
    const table: Record<string, ParsedGeneRecord> = {};
    for (const file of readdirSync(dir)) {
      for (const g of JSON.parse(readFileSync(resolve(dir, file), 'utf-8'))) {
        table[g.gene] = gene(g.effectDominant, g.effectRecessive, g.breed);
      }
    }
    return table;
  }

  it('finds 178 useful generic horse genes in the bundled tables', () => {
    const table = bundled('horse');
    expect(genesInScope(table)).toHaveLength(256);
    const values = [...bestTarget(table).values()];
    expect(values.filter((v) => v === 'R')).toHaveLength(127);
    expect(values.filter((v) => v === 'D')).toHaveLength(51);
    expect(genesInScope(table, 'Kurbone')).toHaveLength(256 + 132);
  });

  it('finds 141 useful beewasp genes in the bundled tables, all recessive', () => {
    const table = bundled('beewasp');
    expect(genesInScope(table)).toHaveLength(238);
    const best = bestTarget(table);
    expect(best.size).toBe(141);
    expect(new Set(best.values())).toEqual(new Set(['R']));
  });
});

describe('targetFromPet', () => {
  it('keeps D and R, improves x, and leaves out unread genes', () => {
    const pet = loci({ '01A1': R, '01A2': x, '01A3': x, '02A1': U, '13A1': R });
    expect([...targetFromPet(pet, GENES)]).toEqual([
      ['01A1', 'R'],
      ['01A2', 'R'],
    ]);
    expect(targetFromPet(pet, GENES, 'Kurbone').get('13A1')).toBe('R');
  });
});

describe('geneWorth', () => {
  const plus8 = gene('None', 'Toughness+');
  const measured = sizes({ '01A1:recessive': 8 });

  it('counts points past 100 for a quarter', () => {
    expect(geneWorth(plus8, '01A1', R, { toughness: 60 }, measured)).toBe(8);
    expect(geneWorth(plus8, '01A1', R, { toughness: 96 }, measured)).toBe(5);
    expect(geneWorth(plus8, '01A1', R, { toughness: 100 }, measured)).toBe(2);
    expect(geneWorth(plus8, '01A1', R, {}, measured)).toBe(8);
  });

  it('counts an unmeasured effect as one point', () => {
    expect(geneWorth(plus8, '01A1', R)).toBe(1);
  });

  it('takes the gap per attribute when a gene moves two', () => {
    const both = sizes({ '01A2:dominant': -2, '01A2:recessive': 5 });
    expect(targetGains(GENES['01A2'], '01A2', R, both)).toEqual(
      new Map([
        ['temperament', 5],
        ['virility', 2],
      ]),
    );
    expect(geneWorth(GENES['01A2'], '01A2', R, { temperament: 100, virility: 50 }, both)).toBe(5 * 0.25 + 2);
  });

  it('takes a swing gene as its measured gap', () => {
    const swing = gene('Enthusiasm-', 'Enthusiasm+');
    expect(geneWorth(swing, '01A4', R, {}, sizes({ '01A4:recessive': 6, '01A4:dominant': 0 }))).toBe(6);
  });

  it('is negative for the worse version', () => {
    expect(geneWorth(plus8, '01A1', D, { toughness: 100 }, measured)).toBe(-8);
  });
});

describe('locusStatus', () => {
  it('counts the copies of the target version', () => {
    expect([R, x, D, U, undefined].map((t) => targetCopies(t, R))).toEqual([2, 1, 0, null, null]);
    expect([D, x, R, U].map((t) => targetCopies(t, D))).toEqual([2, 1, 0, null]);
  });

  it('returns the five states', () => {
    expect(locusStatus(R, R, R)).toBe('done');
    expect(locusStatus(R, x, R)).toBe('both-can-pass');
    expect(locusStatus(R, D, x)).toBe('one-can-pass');
    expect(locusStatus(R, D, D, [D, x])).toBe('in-stable');
    expect(locusStatus(R, D, D, [D])).toBe('nobody');
    expect(locusStatus(D, D, D)).toBe('done');
  });

  it('never reports an unread gene as missing', () => {
    expect(locusStatus(R, U, D)).toBe('unknown');
    expect(locusStatus(R, undefined, R)).toBe('unknown');
    expect(locusStatus(R, D, D, [D, U])).toBe('unknown');
    expect(locusStatus(R, D, D, [U, x])).toBe('in-stable');
  });
});

describe('chromosomeProgress', () => {
  it('summarises each chromosome of a pair', () => {
    const targets = targetsOf({ '02A1': D, '01A1': R, '01A2': R, '01A3': R, '01A4': R });
    const sire = loci({ '01A1': R, '01A2': x, '01A3': x, '01A4': U, '02A1': U });
    const dam = loci({ '01A1': R, '01A2': R, '01A3': x, '01A4': R, '02A1': R });
    expect(chromosomeProgress(targets, sire, dam, () => 3)).toEqual([
      { chromosome: '01', targets: 4, done: 1, blocked: 0, unknown: 1, worthLeft: 6, chance: 0.5 * 0.25 },
      // Blocked by the dam, whatever the unread sire is.
      { chromosome: '02', targets: 1, done: 0, blocked: 1, unknown: 0, worthLeft: 3, chance: 0 },
    ]);
  });

  it('has nothing left when every gene is done', () => {
    const [row] = chromosomeProgress(targetsOf({ '01A1': R }), loci({ '01A1': R }), loci({ '01A1': R }), () => 3);
    expect(row).toMatchObject({ done: 1, worthLeft: 0, chance: 1 });
  });
});

describe('an animal and a pair against any target map', () => {
  const targets = targetsOf({ '01A1': R, '01A2': R, '02A1': D });

  it('counts genes on target, carried, blocked and hidden', () => {
    const progress = animalProgress(loci({ '01A1': R, '01A2': x, '02A1': R }), targets);
    expect(progress).toEqual({ onTarget: 1, carrier: 1, blocked: ['02A1'], hidden: 0 });
    expect(allelesToGo(progress)).toBe(3);
    expect(animalProgress(loci({ '01A1': U }), targets).hidden).toBe(3);
  });

  it('gives the spread of alleles to go in a foal', () => {
    const result = pairOutlook(
      loci({ '01A1': R, '01A2': x, '02A1': x }),
      loci({ '01A1': R, '01A2': R, '02A1': x }),
      targets,
    );
    expect(result.pOnTarget).toBe(0.125);
    expect(result.expected).toBe(1.75);
    expect(result.toGo).toEqual([0.125, 0.375, 0.375, 0.125, 0, 0, 0]);
    expect(closerThan(result.toGo, 2)).toBe(0.5);
    expect(closerThan(result.toGo, 0)).toBe(0);
  });

  it('names blocked genes and leaves out hidden ones', () => {
    const result = pairOutlook(loci({ '01A1': D, '01A2': U }), loci({ '01A1': R, '01A2': R }), targets);
    expect(result).toMatchObject({ pOnTarget: 0, blocked: ['01A1'], expected: 0 });
  });
});
