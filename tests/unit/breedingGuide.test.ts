import { describe, expect, it } from 'vitest';
import { GeneType } from '#lib/types/index.js';
import {
  averageFixed,
  buildGuide,
  classify,
  foalAdvice,
  type GuideGene,
  type GuidePet,
  guideGenes,
  guidePet,
  pickLine,
} from '#lib/utils/breedingGuide.js';

// Four genes on chromosome 1 and three on chromosome 2, the last ones worth more.
const IDS = ['01A1', '01A2', '01A3', '01A4', '02A1', '02A2', '02A3'];
const GENES: GuideGene[] = IDS.map((gene, i) => ({ gene, target: GeneType.RECESSIVE, worth: i + 1 }));
/** Copies as digits, with ? for hidden. */
const pet = (id: number, sex: 'm' | 'f', copies: string): GuidePet => ({
  id,
  male: sex === 'm',
  copies: [...copies].map((c) => (c === '?' ? null : (Number(c) as 0 | 1 | 2))),
});
const guide = (pets: GuidePet[], options = {}) => buildGuide(GENES, pets, options);
const crosses = (pets: GuidePet[], options = {}) =>
  guide(pets, options).crosses.map((c) => [c.phase, c.sire.pet.id, c.dam.pet.id, c.gene === null ? null : IDS[c.gene]]);

const SIRE = pet(1, 'm', '2222000');
const DAM = pet(2, 'f', '2222000');

describe('guideGenes', () => {
  it('reads copies of the target version, and weighs every gene', () => {
    const genes = guideGenes(new Map([['01A1', GeneType.RECESSIVE]]), () => 0);
    expect(genes[0].worth).toBeGreaterThan(0);
    expect(guidePet(1, true, new Map([['01A1', GeneType.MIXED]]), genes).copies).toEqual([1]);
    expect(guidePet(1, true, new Map(), genes).copies).toEqual([null]);
  });
});

describe('a male clear on chromosome 1 and a female with one wanted gene on chromosome 2', () => {
  const male = pet(1, 'm', '2222000');
  const female = pet(2, 'f', '0100100');

  it('keeps the male as the line and brings the gene in, though chromosome 1 drops to one copy', () => {
    const { line, members, crosses: list } = guide([male, female]);
    expect([line.sire?.id, line.dam]).toEqual([1, null]);
    expect(line.kept).toEqual([0, 1, 2, 3]);
    expect(members[1]).toMatchObject({ role: 'donor', news: [4], one: [1], none: [0, 2, 3] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ phase: 'bring', gene: 4, chance: 0.5 });
  });

  it('goes on to recover, then to fix', () => {
    // A daughter with the gene and one copy of all of chromosome 1.
    expect(crosses([male, female, pet(3, 'f', '1211100')])).toEqual([['recover', 1, 3, '02A1']]);
    // A son and a daughter with chromosome 1 back.
    const son = pet(4, 'm', '2222100');
    const daughter = pet(5, 'f', '2222100');
    expect(crosses([male, female, son, daughter])[0]).toEqual(['fix', 4, 5, '02A1']);
  });
});

describe('pickLine', () => {
  it('takes the best pair, or the animals the player picks', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2220000'), pet(4, 'f', '2220000')];
    expect(pickLine(GENES, pets)).toMatchObject({ sire: { id: 1 }, dam: { id: 2 }, kept: [0, 1, 2, 3], open: [] });
    expect(pickLine(GENES, pets, { sire: 3, dam: 4 })).toMatchObject({
      sire: { id: 3 },
      dam: { id: 4 },
      kept: [0, 1, 2],
    });
  });

  it('works with one gender, and with none', () => {
    expect(pickLine(GENES, [DAM])).toMatchObject({ sire: null, dam: { id: 2 } });
    expect(guide([])).toMatchObject({ crosses: [], news: [], spareLine: null });
    expect(guide([DAM]).crosses).toEqual([]);
  });
});

describe('classify', () => {
  it('reads the phase of an animal off its genome', () => {
    const line = pickLine(GENES, [SIRE, DAM], { sire: 1, dam: 2 });
    const role = (copies: string) => classify(GENES, line, pet(9, 'm', copies)).role;
    expect(role('2222000')).toBe('spare');
    expect(role('2222010')).toBe('ready');
    expect(role('2212010')).toBe('carrier');
    expect(role('2202010')).toBe('donor');
    expect(role('2212000')).toBe('none');
    expect(role('????010')).toBe('donor');
  });
});

describe('buildGuide', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };

  it('fixes a gene when a male and a female have it and every kept gene', () => {
    const { crosses: list } = guide([SIRE, DAM, pet(3, 'm', '2222100'), pet(4, 'f', '2222200')], LINE);
    expect(list[0]).toMatchObject({ phase: 'fix', gene: 4, chance: 0.5 });
  });

  it('goes on with carriers before it starts on a new gene', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000002'), pet(4, 'f', '2111100')];
    expect(crosses(pets, LINE)).toEqual([['recover', 1, 4, '02A1']]);
  });

  it('starts with the most valuable gene and the donor that costs the least', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000012'), pet(4, 'f', '2200001'), pet(5, 'm', '0000100')];
    // The donor of the other gender takes the other line animal.
    expect(crosses(pets, LINE)).toEqual([
      ['bring', 1, 4, '02A3'],
      ['bring', 5, 2, '02A1'],
    ]);
    expect(crosses(pets, { ...LINE, slots: 1 })).toHaveLength(1);
    expect(crosses(pets, { ...LINE, first: ['02A2'] })[0]).toEqual(['bring', 1, 3, '02A2']);
  });

  it('prefers a cheaper donor of a gene worth a little less', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000001'), pet(4, 'f', '2220010')];
    expect(crosses(pets, LINE)[0]).toEqual(['bring', 1, 4, '02A2']);
  });

  it('uses each animal once, and spares before the line', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2222000'), pet(4, 'f', '0000001'), pet(5, 'f', '0000010')];
    const list = crosses(pets, LINE);
    expect(list.slice(0, 2)).toEqual([
      ['bring', 3, 4, '02A3'],
      ['bring', 1, 5, '02A2'],
    ]);
    const animals = list.flatMap(([, sire, dam]) => [sire, dam]);
    expect(new Set(animals).size).toBe(animals.length);
  });

  it('breeds the line for spare animals when it is free, and offers it when it is not', () => {
    expect(crosses([SIRE, DAM], LINE)).toEqual([['line', 1, 2, null]]);
    const busy = guide([SIRE, DAM, pet(3, 'f', '0000001')], LINE);
    expect(busy.crosses.map((c) => c.phase)).toEqual(['bring']);
    expect(busy.spareLine).toMatchObject({ sire: { pet: { id: 1 } }, dam: { pet: { id: 2 } } });
  });

  it('tells genes nobody has from genes a genome hides', () => {
    const result = guide([SIRE, pet(2, 'f', '222200?'), pet(3, 'f', '0000100')], LINE);
    expect([result.news.map((g) => g.index), result.missing, result.hidden]).toEqual([[4], [5], [6]]);
  });
});

describe('foalAdvice', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };
  const carrier = pet(3, 'f', '2111100');
  const judge = (foal: GuidePet) => foalAdvice(GENES, foal, [SIRE, DAM, carrier, foal], LINE);

  it('keeps a foal that still has the gene and recovered more', () => {
    const advice = judge(pet(9, 'f', '2212100'));
    expect(advice).toMatchObject({
      verdict: 'ahead',
      genes: [4],
      recovered: [1, 3],
      behind: [],
      other: { pet: { id: 3 } },
    });
  });

  it('does not keep one that recovered nothing, or lost the gene', () => {
    expect(judge(pet(9, 'f', '1111100'))).toMatchObject({ verdict: 'behind', behind: [0] });
    expect(judge(pet(9, 'f', '2212000')).verdict).toBe('none');
  });

  it('knows a finished carrier, a spare, a donor and a better line animal', () => {
    expect(judge(pet(9, 'f', '2222100')).verdict).toBe('ready');
    expect(judge(pet(9, 'f', '2222000')).verdict).toBe('spare');
    expect(judge(pet(9, 'f', '2000001'))).toMatchObject({ verdict: 'donor', genes: [6] });
    expect(judge(pet(9, 'f', '2222200'))).toMatchObject({ verdict: 'replaces', other: { pet: { id: 2 } } });
  });
});

describe('averageFixed', () => {
  it('adds the chances of two copies', () => {
    expect(averageFixed(pet(1, 'm', '2210000'), pet(2, 'f', '2110000'))).toBe(1.75);
  });
});
